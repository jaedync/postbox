// Movement on a real server: it starts with the press, ends at rest and never holds back the reader.
//   cargo build -p postbox-cli && node --test web/test/movement_webkit.mjs
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { freshBrowser, startServer } from './lan_hub.mjs';

const rowOf = (page, title) => page.locator('.thread-row').filter({ hasText: title });
const plate = (page, title) => rowOf(page, title).locator('.thread-row-top-wrap');
const atRest = (page) => page.waitForFunction(() => document.getAnimations().every((a) => a.playState !== 'running'));

async function hub(t, profile, options) {
  const server = await startServer(t, '--mode', 'local');
  for (const title of ['First topic', 'Second topic', 'Third topic']) await server.topic(title);
  const { page } = await freshBrowser(t, server, profile, options);
  await rowOf(page, 'First topic').waitFor();
  return { server, page };
}

/** Records each movement of the page and each forced layout, from the first script on. */
const watch = async (page) => page.addInitScript(() => {
  window.moves = new Map();
  window.layouts = 0;
  const { get } = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'offsetWidth');
  Object.defineProperty(HTMLElement.prototype, 'offsetWidth', { get() { window.layouts += 1; return get.call(this); } });
  const look = () => {
    for (const { effect, transitionProperty, animationName } of document.getAnimations()) {
      // The cold-start wordmark reveal precedes user input and is not an interactive press motion.
      if (effect.target?.closest?.('#startup')) continue;
      const { duration, delay, iterations } = effect.getComputedTiming();
      const what = effect.target?.className + ' ' + (effect.pseudoElement ?? '') + ' ' + (transitionProperty ?? animationName ?? 'animate');
      if (iterations === 1) window.moves.set(what, duration + delay);
    }
    requestAnimationFrame(look);
  };
  requestAnimationFrame(look);
});
const longMoves = (page) => page.evaluate(() => [...window.moves].filter(([, ms]) => ms > 150));

test('desktop: the new row has its plate in the first frame, and no late work follows a choice', async (t) => {
  const { page } = await hub(t, 'desktop', { prepare: watch });
  await rowOf(page, 'First topic').locator('.thread-row-main').click();
  // Move the pointer off First topic so :hover does not tint its plate after programmatic selection.
  await page.mouse.move(0, 0);
  await atRest(page);
  const places = () => page.locator('.thread-row').evaluateAll((rows) => rows.map((n) => n.offsetTop));
  const before = await places();
  const first = await page.evaluate(async () => {
    const row = [...document.querySelectorAll('.thread-row')].find((n) => n.textContent.includes('Third topic'));
    window.layouts = 0;
    row.querySelector('.thread-row-main').click();
    const chosen = row.classList.contains('is-selected');
    await new Promise((done) => requestAnimationFrame(done));
    return { chosen, title: document.querySelector('.thread-detail-title')?.textContent };
  });
  assert.equal(first.chosen, true, 'the choice shows with the press');
  assert.match(first.title, /Third topic/, 'and its topic in the first frame');
  assert.deepEqual(await places(), before, 'no row changes its place');
  await page.waitForTimeout(500);
  await atRest(page);
  assert.equal(await page.evaluate(() => window.layouts), 0, 'no forced layout after the choice');
  const color = (title) => plate(page, title).evaluate((n) => getComputedStyle(n).backgroundColor);
  assert.equal(await color('Third topic'), await page.evaluate(() => {
    const probe = document.body.appendChild(document.createElement('i'));
    probe.style.background = 'var(--raised)';
    const { backgroundColor } = getComputedStyle(probe);
    probe.remove();
    return backgroundColor;
  }));
  assert.equal(await color('First topic'), 'rgba(0, 0, 0, 0)');
  assert.deepEqual(await longMoves(page), []);
});

for (const profile of ['iPhone 15', 'iPad Pro 11', 'desktop']) {
  for (const command of ['Snooze', 'Trash']) {
    test(`${profile}: ${command} acts in the frame of the press, and a refused request brings the topic back`, async (t) => {
      const { page } = await hub(t, profile, { prepare: watch });
      let refuse;
      const refused = new Promise((resolve) => { refuse = resolve; });
      const asked = [];
      await page.route(/\/api\/threads\/[^/]+\/(?:trash|command)$/, async (route) => {
        asked.push(route.request().url());
        await refused;
        await route.fulfill({ status: 503, contentType: 'application/json', body: '{"error":"The hub is busy."}' });
      });
      const titles = () => page.locator('.thread-row').evaluateAll((rows) => rows.map((n) => n.querySelector('.thread-row-title, .thread-title, strong')?.textContent ?? n.textContent));
      const before = await titles();
      const desktop = profile === 'desktop';
      if (desktop) await rowOf(page, 'Second topic').locator('.thread-row-main').click();
      else {
        await page.locator('.mail-select-toggle-btn').filter({ visible: true }).first().tap();
        await rowOf(page, 'Second topic').locator('.row-check-btn').tap();
      }
      await atRest(page);
      // The press and its first frame, in the page itself: no timer of the test adds time.
      const frame = await page.evaluate(async ([command, desktop]) => {
        window.moves.clear();
        const { fetch } = window;
        let sent = 0;
        window.fetch = (...args) => { sent += /\/api\/threads\/[^/]+\/(?:trash|command)$/.test(String(args[0]?.url ?? args[0])) ? 1 : 0; return fetch.apply(window, args); };
        if (desktop) document.activeElement.dispatchEvent(new KeyboardEvent('keydown', { key: command === 'Trash' ? '#' : 's', bubbles: true, cancelable: true }));
        else [...document.querySelectorAll('.bulk-command')].find((n) => n.textContent.includes(command)).click();
        await new Promise((done) => requestAnimationFrame(done));
        window.fetch = fetch;
        return { sent, listed: [...document.querySelectorAll('.thread-row')].some((n) => n.textContent.includes('Second topic')) };
      }, [command, desktop]);
      assert.deepEqual(frame, { sent: 1, listed: false }, 'the request is on its way and the row is gone');
      if (desktop) assert.doesNotMatch(await page.locator('.thread-detail-title').first().textContent(), /Second topic/, 'the next topic is open');
      refuse();
      await page.getByText('The hub is busy.').first().waitFor();
      await rowOf(page, 'Second topic').waitFor();
      assert.deepEqual(await titles(), before, 'the topic is back in its place');
      await atRest(page);
      assert.equal(await rowOf(page, 'Second topic').evaluate((n) => Number(getComputedStyle(n).opacity)), 1);
      assert.equal(new Set(asked).size, 1);
      assert.deepEqual(await longMoves(page), []);
      assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
    });
  }
}

test('iPhone 15: a topic comes in as a screen, and Back returns the list', async (t) => {
  const { page } = await hub(t, 'iPhone 15');
  await rowOf(page, 'Second topic').locator('.thread-row-main').tap();
  await page.locator('.thread-detail-title').filter({ hasText: 'Second topic' }).waitFor();
  await atRest(page);
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
  await page.locator('#mobile-back-btn').tap();
  await rowOf(page, 'Second topic').waitFor();
  await atRest(page);
  assert.equal(await page.locator('#list-pane').evaluate((n) => getComputedStyle(n).transform), 'none');
});

test('iPhone 15: a sheet that closes is out of reach at once and then gone', async (t) => {
  const { page } = await hub(t, 'iPhone 15', { prepare: watch });
  await rowOf(page, 'Second topic').locator('.thread-row-main').tap();
  const more = page.locator('[aria-haspopup="menu"]').filter({ visible: true }).first();
  await more.tap();
  await page.locator('.overlay [role="menuitem"]').first().waitFor();
  await atRest(page);
  await page.touchscreen.tap(100, 60);
  await page.waitForFunction(() => document.querySelectorAll('.overlay:not([inert])').length === 0);
  await page.locator('.overlay').waitFor({ state: 'detached' });
  assert.deepEqual(await longMoves(page), []);
});

test('iPhone 15: with reduced motion a topic and a sheet open and close without a movement', async (t) => {
  /** The movements that a reader can see. With reduced motion styles.css gives an animation 0.01 ms. */
  const visibleMoves = async (reducedMotion) => {
    const { page } = await hub(t, 'iPhone 15', { reducedMotion, prepare: watch });
    await rowOf(page, 'Second topic').locator('.thread-row-main').tap();
    await page.locator('.thread-detail-title').filter({ hasText: 'Second topic' }).waitFor();
    await atRest(page);
    await page.locator('[aria-haspopup="menu"]').filter({ visible: true }).first().tap();
    await page.locator('.overlay [role="menuitem"]').first().waitFor();
    await atRest(page);
    await page.touchscreen.tap(100, 60);
    await page.locator('.overlay').waitFor({ state: 'detached' });
    await page.locator('#mobile-back-btn').tap();
    await rowOf(page, 'Second topic').waitFor();
    await atRest(page);
    return page.evaluate(() => [...window.moves].filter(([, ms]) => ms > 1).map(([what]) => what));
  };
  const usual = await visibleMoves('no-preference');
  for (const kind of [/ animate$/, / sheet-up$/]) assert.ok(usual.some((what) => kind.test(what)), `the test sees ${kind} in ${usual}`);
  assert.deepEqual(await visibleMoves('reduce'), []);
});

test('desktop: a press at the edge of a control and a press on what is in it both arrive', async (t) => {
  const server = await startServer(t, '--mode', 'local');
  const fields = [{ id: 'go', type: 'choice', label: 'Go ahead?', options: ['Yes', 'No'] }];
  const made = await server.post('/api/artifacts', { title: 'Release', kind: 'form', create_thread: true, payload: { fields } });
  const { page } = await freshBrowser(t, server, 'desktop', { path: `/mail?artifact=${made.artifact.id}` });
  const no = page.locator('.choice-item').filter({ hasText: 'No' });
  await no.waitFor();
  await atRest(page);
  // The control under the mouse gets smaller during the press. The release must still be on it.
  const pressEdge = async (control) => {
    const { x, y, height } = await control.boundingBox();
    await page.mouse.move(x + 1, y + height / 2);
    await page.mouse.down();
    await page.waitForTimeout(150);
    await page.mouse.up();
  };
  await pressEdge(no);
  assert.ok(await no.locator('input').isChecked());
  // A link or a box in the control gets the press itself, and not the control around it.
  const box = page.locator('.choice-item').filter({ hasText: 'Yes' }).locator('input');
  const { x, y, width, height } = await box.boundingBox();
  await page.mouse.move(x + width / 2, y + height / 2);
  await page.mouse.down();
  await page.waitForTimeout(150);
  const under = await page.evaluate(([x, y]) => document.elementFromPoint(x, y).tagName, [x + width / 2, y + height / 2]);
  await page.mouse.up();
  assert.equal(under, 'INPUT');
  assert.ok(await box.isChecked());
  const submit = page.getByRole('button', { name: 'Submit', exact: true });
  await pressEdge(submit);
  await page.locator('.answer-receipt').waitFor();
});

test('the handle between the panes shows the focus', async (t) => {
  const { page } = await hub(t, 'desktop');
  await rowOf(page, 'First topic').locator('.thread-row-main').click();
  await page.locator('#pane-resizer').focus();
  await page.keyboard.press('Tab');
  await page.keyboard.press('Shift+Tab');
  const ring = await page.locator('#pane-resizer').evaluate((n) => { const s = getComputedStyle(n); return [document.activeElement === n, s.outlineStyle, s.outlineWidth]; });
  assert.deepEqual(ring, [true, 'solid', '2px']);
});

test('desktop: a bound link on the only Inbox topic stays visible while Trash or Snooze is in flight', async (t) => {
  const server = await startServer(t, '--mode', 'local');
  const topic = await server.post('/api/threads', { slug: 'only-bound', title: 'Bound solo', initial_phase: 'inbox', body: 'Bound solo body' });
  const boundId = topic.id ?? topic.thread.id;
  const { page } = await freshBrowser(t, server, 'desktop', { path: `/mail#/thread/${boundId}` });
  await page.locator('.thread-detail-title').filter({ hasText: 'Bound solo' }).waitFor();
  // Remove any other inbox topics via the browser session so only Bound solo remains in Inbox.
  await page.evaluate(async (keepId) => {
    const rows = await (await fetch('/api/threads')).json();
    for (const row of rows) {
      if (row.id !== keepId) await fetch(`/api/threads/${encodeURIComponent(row.id)}/trash`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
    }
  }, boundId);
  await page.waitForFunction(() => document.querySelectorAll('.thread-list .thread-row').length === 1);
  let refuse;
  const refused = new Promise((resolve) => { refuse = resolve; });
  await page.route(`**/api/threads/${boundId}/trash`, async (route) => {
    await refused;
    await route.fulfill({ status: 503, contentType: 'application/json', body: '{"error":"The hub is busy."}' });
  });
  await page.locator('.thread-trash-btn').click();
  await page.waitForTimeout(200);
  assert.equal(await page.locator('.workspace-pane.is-calm').count(), 0, 'bound link must not be wiped by Calm while in flight');
  assert.equal(await page.locator('.thread-detail-title').filter({ hasText: 'Bound solo' }).isVisible(), true);
  refuse();
  await page.getByText('The hub is busy.').first().waitFor();
  assert.equal(await page.locator('.thread-detail-title').filter({ hasText: 'Bound solo' }).isVisible(), true);
});
