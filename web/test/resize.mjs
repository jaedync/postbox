// Build an offline demo with scripts/build-preview.mjs, then run:
// node web/test/resize.mjs <demo-directory> [webkit|chromium]
import assert from 'node:assert/strict';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { after, test } from 'node:test';
import { cancelledFetch } from './webkit-errors.mjs';

const [dir, engine = 'webkit'] = process.argv.slice(2);
const pw = await import(process.env.PLAYWRIGHT_MODULE || 'playwright-core');
const browser = await pw[engine].launch(engine === 'webkit' ? { executablePath: process.env.WEBKIT_LAUNCHER } : {});
after(() => browser.close());
console.log(engine, browser.version());

async function preview(t, width, height = 834) {
  const page = await browser.newPage({ viewport: { width, height }, hasTouch: true, reducedMotion: 'reduce', offline: true });
  const errors = [];
  page.on('pageerror', err => { if (!cancelledFetch(err)) errors.push(err.message); });
  page.on('console', msg => { if (msg.type() === 'error') errors.push(msg.text()); });
  t.after(async () => { await page.close(); assert.deepEqual(errors, []); });
  page.setDefaultTimeout(4000);
  await page.goto(pathToFileURL(resolve(dir, 'index.html')).href);
  await page.locator('.thread-row-main').first().waitFor();
  await page.evaluate(() => document.fonts.ready.then(() => true));
  const resize = async width => {
    await page.setViewportSize({ width, height });
    await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
  };
  return { page, resize };
}

const report = '.thread-row[data-thread-id="sample-report-0"] .thread-row-main';
const reply = '.forum-composer textarea';

async function checkEditor(page, resize, selector, widths) {
  const input = page.locator(selector);
  await input.fill('Check the map again');
  const original = await input.elementHandle();
  await original.evaluate(el => el.setSelectionRange(3, 11, 'backward'));
  for (const width of widths) {
    await resize(width);
    assert.equal(await input.inputValue(), 'Check the map again', `draft at ${width}`);
    assert.deepEqual(await original.evaluate(el => [el.isConnected, document.activeElement === el,
      el.selectionStart, el.selectionEnd, el.selectionDirection, el.offsetWidth > 0]),
    [true, true, 3, 11, 'backward', true], `editor identity, focus and selection at ${width}`);
  }
}

test('a reply stays mounted across tablet, desktop and phone layouts', async t => {
  const { page, resize } = await preview(t, 834);
  await page.locator('[data-mail-filter="artifacts"]').tap();
  await page.locator(report).click();
  await checkEditor(page, resize, reply, [1194, 1023, 1024, 767, 768, 1024]);
  assert.equal(await page.locator('.thread-row.is-selected').getAttribute('data-thread-id'), 'sample-report-0');
});

test('a focused desktop form and a held receipt both survive rotation', async t => {
  const { page, resize } = await preview(t, 1024);
  await checkEditor(page, resize, '.form-feedback textarea', [1023, 1024]);
  await page.getByText('No', { exact: true }).click();
  await page.locator('.form-actions button[type=submit]').click();
  await page.locator('.answer-receipt').waitFor();
  await checkEditor(page, resize, reply, [1023, 1024, 834, 1194]);
  assert.ok(await page.locator('.answer-receipt').isVisible());
});

test('Select and keyboard navigation work after widening a thread or pressing Enter', async t => {
  const { page, resize } = await preview(t, 834);
  await page.locator('[data-mail-filter="artifacts"]').tap();
  await page.locator(report).click();
  await page.locator(reply).fill('Keep me when selecting');
  await resize(1194);
  const rows = await page.locator('.thread-row').count();
  const select = page.locator('.mail-select-toggle-btn');
  await select.tap();
  assert.equal(await page.locator('.row-check-btn').count(), rows);
  await page.locator(report).click();
  for (const width of [767, 768, 1023, 1024]) {
    await resize(width);
    assert.ok(await page.locator('#bulk-bar').isVisible());
    assert.equal(await page.locator('.row-check-btn[aria-checked=true]').count(), 1);
  }
  assert.equal(await page.locator(reply).inputValue(), 'Keep me when selecting');
  await page.keyboard.press('Escape');
  await page.evaluate(() => document.activeElement.blur());
  await page.keyboard.press('Enter');
  await select.click();
  assert.equal(await page.locator('.row-check-btn').count(), rows);
  await page.keyboard.press('Escape');
  await page.keyboard.press('j');
  assert.equal(await page.locator('.thread-row.is-selected').getAttribute('data-thread-id'), 'sample-report-1');
});

test('a narrow reader returns to the same list position after a round trip', async t => {
  const { page, resize } = await preview(t, 834, 550);
  // All still has a long list. Width changes can reflow rows above the anchor.
  await page.locator('[data-mail-filter="all"]').tap();
  const list = page.locator('#list-content');
  const detail = page.locator('#detail-pane');
  const row = page.locator('[data-thread-id="sample-request-7"] .thread-row-main');
  const offset = () => row.evaluate(el => el.getBoundingClientRect().top - el.closest('#list-content').getBoundingClientRect().top);
  await list.evaluate(el => { el.scrollTop = 420; });
  assert.equal(await list.evaluate(el => el.scrollTop), 420);
  const before = await offset();
  await row.click();
  await detail.evaluate(el => { el.scrollTop = 130; });
  for (const width of [1024, 1023, 767]) {
    await resize(width);
    assert.equal(await detail.evaluate(el => el.scrollTop), 130, `reading position at ${width}`);
  }
  await page.locator('#mobile-back-btn').click();
  assert.ok(Math.abs((await offset()) - before) <= 1, 'Keep the same row under the reader’s finger');
});

test('resize and reopening Search preserve the last query', async t => {
  const { page, resize } = await preview(t, 834);
  await page.locator('#header-search-btn').click();
  await checkEditor(page, resize, '.search-form input', [1024, 767, 768]);
  await page.keyboard.press('Escape');
  await page.locator('#header-search-btn').click();
  assert.equal(await page.locator('.search-form input').inputValue(), 'Check the map again');
});

test('only the visible navigation accepts focus and a drawer cannot cover a wider layout', async t => {
  const { page, resize } = await preview(t, 834);
  const focused = () => page.evaluate(() => document.activeElement.id);
  await page.keyboard.press('Tab');
  assert.equal(await focused(), 'menu-btn');
  const menu = page.locator('#menu-btn');
  for (const width of [1194, 767]) {
    await menu.click();
    await resize(900);
    for (const key of ['Shift+Tab', 'Tab', 'Tab', 'Tab', 'Tab', 'Tab', 'Tab']) {
      await page.keyboard.press(key);
      assert.ok(await page.evaluate(() => document.activeElement.closest('#sidebar') !== null));
    }
    await resize(width);
    assert.equal(await menu.getAttribute('aria-expanded'), 'false');
    assert.equal(await page.locator('#drawer-backdrop').isVisible(), false);
    assert.ok(await page.evaluate(() => !document.querySelector('.main-column').inert));
    await resize(834);
    assert.equal(await page.locator('#sidebar').getAttribute('aria-hidden'), 'true');
  }
  await menu.click();
  await page.keyboard.press('Escape');
  assert.equal(await focused(), 'menu-btn');
});

test('the separator reports the real cap and uses drag distance, not the grab point', async t => {
  const { page, resize } = await preview(t, 1024);
  const handle = page.locator('#pane-resizer');
  const width = () => page.locator('#list-pane').evaluate(el => Math.round(el.getBoundingClientRect().width));
  const cap = await width();
  for (let i = 0; i < 7; i++) await handle.press('ArrowRight');
  assert.equal(Number(await handle.getAttribute('aria-valuemax')), cap);
  assert.equal(Number(await handle.getAttribute('aria-valuenow')), cap);
  await handle.press('ArrowLeft');
  assert.equal(await width(), cap - 24);
  await resize(1440);
  const start = await width();
  await handle.tap();
  assert.equal(await width(), start);
  await handle.click();
  assert.equal(await width(), start);
  const { x, y } = await handle.boundingBox();
  await page.mouse.move(x + 1, y + 30);
  await page.mouse.down();
  await page.mouse.move(x + 44, y + 30);
  await page.mouse.up();
  assert.equal(await width(), start + 43);
  await page.mouse.down();
  await page.mouse.move(x + 80, y + 30);
  assert.equal(await width(), start + 79);
  await resize(1023);
  await page.mouse.up();
  await resize(1440);
  assert.equal(await width(), start + 43);
  assert.equal(await page.locator('body.resizing').count(), 0);
});
