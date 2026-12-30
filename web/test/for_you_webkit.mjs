// cargo build --bin postbox && node --test web/test/for_you_webkit.mjs
// For you, the artifacts and the settings of the app, in WebKit with touch on a real hub. With SHOTS=<folder> it
// also takes a picture of each screen.
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { test } from 'node:test';
import { assertSoon, hub, layoutOk, open } from './live_hub.mjs';

// A picture of the painting itself needs PAINTING=<file>.
const { SHOTS, PAINTING } = process.env;
const PAPER = '<svg xmlns="http://www.w3.org/2000/svg" width="1585" height="1100"><rect width="1585" height="1100" fill="#cdd8d3"/></svg>';
async function shot(page, name) {
  if (SHOTS) await page.screenshot({ path: join(SHOTS, name + '.png') });
  await layoutOk(page, name);
}
const field = (id, label, options) => ({ id, type: 'choice', label, required: true, options });
const card = (page, title) => page.locator('.flow-list > .ask').filter({ has: page.locator('.ask-title', { hasText: title }) });
const cards = (page) => page.locator('.flow-list > .ask');
const titles = (page) => page.locator('.flow-list > .ask .ask-title').allTextContents();

async function seeded(t, profile, count = 3) {
  const h = await hub(t);
  await h.person('POST', '/api/channels', { name: 'infra', purpose: 'The hub and its machines' });
  const mira = await h.agent('mira');
  const asks = [];
  for (let n = 1; n <= count; n++) asks.push(await mira.ask('Question ' + n, 'infra', [field('go', 'Which way?', ['Keep the cache', 'Clear the cache', 'Ask me again tomorrow'])]));
  return { h, mira, asks, ...(await open(t, h, profile)) };
}

for (const profile of ['iPhone 15', 'iPad Pro 11']) {
  test(profile + ': an answer takes its card away at once, and the last one opens the painting', async (t) => {
    const { h, page, asks, faults } = await seeded(t, profile);
    await assertSoon(async () => (await page.locator('.ask .choice-item').count()) === 9, 'three questions with their choices');
    const order = await titles(page);
    assert.equal(order.length, 3);
    assert.equal(await page.locator('.form-card.is-short, .fold').count(), 0, 'each question shows all its choices');
    await shot(page, profile + ' for you');

    await page.route('**/api/calm/current', (route) => route.fulfill({ json: { available: true, date: 'today', period: 'day', season: 'winter', painting: { id: 'aic-113100', title: 'North Woods Club, Adirondacks', artist: 'Winslow Homer', date: '1892', museum: 'aic', page: 'https://www.artic.edu/artworks/113100', w: 1585, h: 1100, url: '/paintings/aic-113100.webp' } } }));
    await page.route('**/paintings/*.webp', (route) => route.fulfill(PAINTING ? { path: PAINTING } : { contentType: 'image/svg+xml', body: PAPER }));
    let release;
    const held = new Promise((done) => { release = done; });
    await page.route('**/api/artifacts/*/answers', async (route) => { if (route.request().method() === 'POST') await held; await route.continue(); });
    const count = () => page.locator(profile === 'iPhone 15' ? '.tab-bar .count' : '#side-you .count').textContent();
    assert.equal(await count(), '3');
    const first = cards(page).first();
    await first.getByText('Clear the cache').tap();
    await first.locator('.form-actions [type=submit]').tap();
    // The hub has not answered yet.
    await assertSoon(async () => (await titles(page)).join() === order.slice(1).join(), 'the card goes before the hub answers');
    assert.equal(await count(), '2');
    release();
    await page.getByText('Sent to mira', { exact: false }).waitFor();
    await page.waitForFunction(() => !document.querySelector('.leaving'));
    const next = await cards(page).first().boundingBox();
    const flow = await page.locator('#flow').boundingBox();
    assert.ok(next.y >= flow.y && next.y < flow.y + 40, `the next card stands at the top: ${next.y}, ${flow.y}`);
    const sent = asks.find((_, n) => 'Question ' + (n + 1) === order[0]);
    const { answers } = await h.person('GET', `/api/artifacts/${sent.artifact}/answers`);
    assert.match(JSON.stringify(answers), /Clear the cache/);

    for (let left = 2; left > 0; left--) {
      const next = cards(page).first();
      await next.getByText('Keep the cache').tap();
      await next.locator('.form-actions [type=submit]').tap();
      await assertSoon(async () => (await cards(page).count()) === left - 1, 'the card goes');
    }
    const calm = page.locator('.flow-list .calm');
    await calm.waitFor();
    await calm.getByText('Winslow Homer').waitFor();
    const art = await calm.locator('img').boundingBox();
    const room = await page.locator('#flow').boundingBox();
    assert.ok(art.y >= room.y && art.y + art.height <= room.y + room.height, 'the whole painting is in view');
    await shot(page, profile + ' painting');
    assert.equal(await page.locator('.tab-bar .count, #side-you .count').count(), 0);
    assert.deepEqual(faults, []);
  });
}

test('iPhone 15: an answer that the hub does not take comes back with my choice', async (t) => {
  const { page } = await seeded(t, 'iPhone 15', 2);
  await cards(page).nth(1).waitFor();
  const [title] = await titles(page);
  await page.route('**/api/artifacts/*/answers', (route) => (route.request().method() === 'POST' ? route.fulfill({ status: 500, body: 'lock poisoned' }) : route.continue()));
  const first = cards(page).first();
  await first.getByText('Clear the cache').tap();
  await first.locator('.form-feedback textarea').fill('After the backup');
  await first.locator('.form-actions [type=submit]').tap();
  await page.locator('.notice-bar.is-error').waitFor();
  await assertSoon(async () => (await titles(page))[0] === title, 'the card comes back to its place');
  assert.equal(await first.locator('.choice-item.is-checked').textContent(), 'Clear the cache');
  assert.equal(await first.locator('.form-feedback textarea').inputValue(), 'After the backup');
  await page.unrouteAll({ behavior: 'wait' });
  await first.locator('.form-actions [type=submit]').tap();
  await assertSoon(async () => (await cards(page).count()) === 1, 'the second try goes through');
});

test('iPhone 15: a question in words has its box in the card, and my reply answers it', async (t) => {
  const h = await hub(t);
  await h.person('POST', '/api/channels', { name: 'infra', purpose: '' });
  const mira = await h.agent('mira');
  const id = await mira.post('Move the backups', 'The disk is at 92%.', 'infra');
  await mira.run('POST', `/api/threads/${id}/command`, { action: 'claim' });
  await mira.say(id, 'May I move the old backups to the NAS?');
  await mira.run('POST', `/api/threads/${id}/command`, { action: 'ask_human' });
  const { page, faults } = await open(t, h, 'iPhone 15');
  const question = cards(page).first();
  await question.getByText('May I move the old backups to the NAS?').waitFor();
  await shot(page, 'words');
  await question.locator('.composer-input').fill('Yes, all of them');
  await question.locator('.composer-send').tap();
  await assertSoon(async () => (await cards(page).count()) === 0, 'the card goes');
  await assertSoon(async () => JSON.stringify(await h.person('GET', `/api/threads/${id}/timeline`)).includes('Yes, all of them'), 'the hub has the reply');
  assert.deepEqual(faults, []);
});

test('iPad Pro 11: a new question moves nothing under my finger', async (t) => {
  const { page, mira } = await seeded(t, 'iPad Pro 11', 3);
  await cards(page).nth(2).waitFor();
  const box = card(page, 'Question 2').locator('.form-feedback textarea');
  await box.tap();
  await box.pressSequentially('A long');
  const before = await box.boundingBox();
  await mira.ask('Question 4', 'infra', [field('go', 'Which way?', ['Left', 'Right'])]);
  await assertSoon(async () => (await cards(page).count()) === 4, 'the new card comes');
  const after = await box.boundingBox();
  assert.ok(Math.abs(after.y - before.y) < 2, `the field moved by ${after.y - before.y} px`);
  assert.equal(await box.evaluate((node) => node === document.activeElement), true);
  await box.pressSequentially(' text');
  assert.equal(await box.inputValue(), 'A long text');
});

test('iPhone 15: a link opens the thing that it names', async (t) => {
  const { h, page, mira, asks } = await seeded(t, 'iPhone 15', 2);
  const doc = await mira.run('POST', '/api/artifacts', { title: 'Disk report', kind: 'markdown', create_thread: true, payload: undefined, body: '# Disk\n\nAll is well.' });
  const thread = doc.thread_id ?? doc.artifact?.thread_id;
  const file = doc.id ?? doc.artifact?.id;
  await mira.run('PUT', `/api/threads/${thread}/channel`, { channel: 'infra' });
  const alone = await mira.run('POST', '/api/artifacts', { title: 'Alone', kind: 'markdown', body: '# Alone\n\nNo thread.' });
  const at = async (path) => { await page.goto('about:blank'); await page.goto(h.origin + path); };
  await at('/#thread/' + asks[0].id);
  await assertSoon(async () => page.url().endsWith('/#/you'), 'a question opens in For you');
  await at('/#/thread/' + thread);
  await assertSoon(async () => page.url().endsWith(`/#/c/infra/t/${thread}/file`), 'a report opens in its channel: ' + page.url());
  await page.locator('#pane').getByText('All is well.').waitFor();
  await at('/?artifact=' + file);
  await assertSoon(async () => page.url().endsWith(`/#/c/infra/t/${thread}/file`), 'the same for an artifact: ' + page.url());
  await at('/#/artifact/' + (alone.id ?? alone.artifact?.id));
  await page.locator('#pane').getByText('No thread.').waitFor();
  assert.match(page.url(), /#\/artifacts\/a\//);
  await at('/#/thread/00000000-0000-7000-8000-000000000000');
  await page.getByText('in the trash or does not exist').waitFor();
});

for (const profile of ['iPhone 15', 'iPad Pro 11']) {
  test(profile + ': all artifacts are in one list, newest first, and each one opens beside it', async (t) => {
    const { h, page, mira, faults } = await seeded(t, profile, 1);
    const made = [];
    for (const title of ['First report', 'Second report', 'Third report']) {
      made.push(await mira.run('POST', '/api/artifacts', { title, kind: 'markdown', create_thread: title !== 'Second report', body: `# ${title}\n\nThe text of ${title.toLowerCase()}.` }));
      const second = Math.floor(Date.now() / 1000); // The hub sorts by the second.
      await assertSoon(() => Math.floor(Date.now() / 1000) > second, 'the next second');
    }
    await (profile === 'iPhone 15' ? page.locator('.tab-bar') : page.locator('.side')).getByRole('link', { name: 'Artifacts' }).tap();
    await assertSoon(async () => (await page.locator('.library .card').count()) === 4, 'four artifacts');
    assert.deepEqual((await page.locator('.library .card-title').allTextContents()).slice(0, 3), ['Third report', 'Second report', 'First report']);
    await shot(page, profile + ' artifacts');
    for (const title of ['Second report', 'Third report']) {
      await page.locator('.library .card', { hasText: title }).tap();
      await page.locator('#pane').getByText(`The text of ${title.toLowerCase()}.`).waitFor();
      if (title === 'Second report') await shot(page, profile + ' artifact open');
      await page.goBack();
      await page.locator('.library .card', { hasText: title }).waitFor();
    }
    await mira.run('POST', '/api/artifacts', { title: 'Fourth report', kind: 'markdown', body: '# Fourth' });
    await assertSoon(async () => (await page.locator('.library .card-title').first().textContent()) === 'Fourth report', 'a new one comes in at the top');
    assert.deepEqual(faults, []);
  });

  test(profile + ': the settings are in the app', async (t) => {
    const { page, faults } = await seeded(t, profile, 1);
    await page.locator(profile === 'iPhone 15' ? '.head-me' : '#side-me').tap();
    await page.getByRole('heading', { name: 'Push notifications' }).waitFor();
    await page.getByRole('heading', { name: 'Password' }).waitFor();
    await page.getByRole('button', { name: 'Dark' }).tap();
    assert.equal(await page.evaluate(() => document.documentElement.style.colorScheme), 'dark');
    await shot(page, profile + ' settings dark');
    await page.getByRole('button', { name: 'Letterpress' }).tap();
    await page.reload();
    await page.getByRole('heading', { name: 'Push notifications' }).waitFor();
    assert.deepEqual(await page.evaluate(() => [localStorage.getItem('postbox_theme'), localStorage.getItem('postbox_theme_preset')]), ['dark', 'letterpress']);
    assert.deepEqual(faults, []);
  });
}
