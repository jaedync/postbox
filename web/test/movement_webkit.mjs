// Movement on a real server: it starts with the press, ends at rest and never holds back the reader.
//   cargo build -p postbox-cli && node --test web/test/movement_webkit.mjs
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { freshBrowser, startServer } from './lan_hub.mjs';

const rowOf = (page, title) => page.locator('.thread-row').filter({ hasText: title });
const plate = (page, title) => rowOf(page, title).locator('.thread-row-top-wrap');
const moving = (page) => page.evaluate(() => document.getAnimations().filter((a) => a.playState === 'running').length);
const atRest = (page) => page.waitForFunction(() => document.getAnimations().every((a) => a.playState !== 'running'));

async function hub(t, profile, options) {
  const server = await startServer(t, '--mode', 'local');
  for (const title of ['First topic', 'Second topic', 'Third topic']) await server.topic(title);
  const { page } = await freshBrowser(t, server, profile, options);
  await rowOf(page, 'First topic').waitFor();
  return { server, page };
}

test('desktop: the chosen plate moves to the new row and rests on the row itself', async (t) => {
  const { page } = await hub(t, 'desktop');
  await rowOf(page, 'First topic').locator('.thread-row-main').click();
  await atRest(page);
  const places = () => page.locator('.thread-row').evaluateAll((rows) => rows.map((n) => n.offsetTop));
  const before = await places();
  await page.evaluate(() => {
    window.glides = 0;
    new MutationObserver((changes) => {
      for (const { target } of changes) if (target.classList.contains('is-gliding')) window.glides += 1;
    }).observe(document.querySelector('.thread-list'), { subtree: true, attributes: true, attributeFilter: ['class'] });
  });
  await rowOf(page, 'Third topic').locator('.thread-row-main').click();
  await page.waitForFunction(() => window.glides > 0);
  assert.deepEqual(await places(), before, 'no row changes its place');
  await atRest(page);
  await page.waitForFunction(() => !document.querySelector('.is-gliding'));
  const color = (title) => plate(page, title).evaluate((n) => getComputedStyle(n).backgroundColor);
  assert.equal(await color('Third topic'), await page.evaluate(() => {
    const probe = document.body.appendChild(document.createElement('i'));
    probe.style.background = 'var(--raised)';
    const { backgroundColor } = getComputedStyle(probe);
    probe.remove();
    return backgroundColor;
  }));
  assert.equal(await color('First topic'), 'rgba(0, 0, 0, 0)');
});

for (const profile of ['iPhone 15', 'desktop']) {
  test(`${profile}: a topic leaves with the press, and a refused request brings it back`, async (t) => {
    const { page } = await hub(t, profile);
    let answer;
    const asked = new Promise((resolve) => { answer = resolve; });
    let refuse;
    const refused = new Promise((resolve) => { refuse = resolve; });
    await page.route('**/api/threads/*/trash', async (route) => {
      answer();
      await refused;
      await route.fulfill({ status: 503, contentType: 'application/json', body: '{"error":"The hub is busy."}' });
    }, { times: 1 });
    if (profile === 'desktop') {
      await rowOf(page, 'Second topic').locator('.thread-row-main').click();
      await page.keyboard.press('#');
    } else {
      await page.locator('.mail-select-toggle-btn').filter({ visible: true }).first().tap();
      await rowOf(page, 'Second topic').locator('.row-check-btn').tap();
      await page.locator('.bulk-command').filter({ hasText: /trash/i }).tap();
    }
    await asked;
    const opacity = () => rowOf(page, 'Second topic').evaluate((n) => Number(getComputedStyle(n).opacity));
    await page.waitForFunction(() => [...document.querySelectorAll('.thread-row')].some((n) => Number(getComputedStyle(n).opacity) < 0.1));
    assert.ok(await opacity() < 0.1, 'the row left before the answer of the hub');
    refuse();
    await page.getByText('The hub is busy.').waitFor();
    assert.equal(await opacity(), 1);
  });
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
  const { page } = await hub(t, 'iPhone 15');
  await rowOf(page, 'Second topic').locator('.thread-row-main').tap();
  const more = page.locator('[aria-haspopup="menu"]').filter({ visible: true }).first();
  await more.tap();
  await page.locator('.overlay [role="menuitem"]').first().waitFor();
  await atRest(page);
  await page.touchscreen.tap(100, 60);
  await page.waitForFunction(() => document.querySelectorAll('.overlay:not([inert])').length === 0);
  await page.locator('.overlay').waitFor({ state: 'detached' });
});

test('reduced motion: a choice changes the screen at once', async (t) => {
  const { page } = await hub(t, 'desktop', { reducedMotion: 'reduce' });
  await rowOf(page, 'First topic').locator('.thread-row-main').click();
  await rowOf(page, 'Third topic').locator('.thread-row-main').click();
  assert.equal(await moving(page), 0);
  assert.equal(await page.locator('.is-gliding').count(), 0);
});

test('desktop: a press at the edge of a control and a press on what is in it both arrive', async (t) => {
  const server = await startServer(t, '--mode', 'local');
  const fields = [{ id: 'go', type: 'choice', label: 'Go ahead?', options: ['Yes', 'No'] }];
  const made = await server.post('/api/artifacts', { title: 'Release', kind: 'form', create_thread: true, payload: { fields } });
  const { page } = await freshBrowser(t, server, 'desktop', { path: `/a/${made.artifact.id}` });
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
