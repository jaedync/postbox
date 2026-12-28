// The library on a real hub: one grid of every artifact, with a picture of its content.
import assert from 'node:assert/strict';
import { join } from 'node:path';
import test from 'node:test';
import { deflateSync, crc32 } from 'node:zlib';
import { browser, devicesUnderTest, hub, password, publish } from './stage_hub.mjs';
import { cancelledFetch } from './webkit-errors.mjs';

const sizes = { ...devicesUnderTest, Mac: { viewport: { width: 1440, height: 900 } } };

function png(width, height, [r, g, b]) {
  const part = (type, data) => {
    const body = Buffer.concat([Buffer.from(type), data]), size = Buffer.alloc(4), sum = Buffer.alloc(4);
    size.writeUInt32BE(data.length);
    sum.writeUInt32BE(crc32(body));
    return Buffer.concat([size, body, sum]);
  };
  const head = Buffer.alloc(13);
  head.writeUInt32BE(width, 0);
  head.writeUInt32BE(height, 4);
  head.set([8, 2], 8);
  const line = Buffer.concat([Buffer.from([0]), Buffer.concat(Array(width).fill(Buffer.from([r, g, b])))]);
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), part('IHDR', head), part('IDAT', deflateSync(Buffer.concat(Array(height).fill(line)))), part('IEND', Buffer.alloc(0))]);
}

async function api(path, body, method = 'POST') {
  const answer = await fetch(hub.origin + path, { method, headers: { authorization: `Bearer ${hub.token}`, 'content-type': 'application/json' }, body: JSON.stringify(body) });
  assert.ok(answer.ok, `${path} ${answer.status}`);
  return answer.json();
}

// 70 older notes are more than one answer of the hub holds.
for (let i = 1; i <= 70; i += 1) await api('/api/artifacts', { title: `Note ${String(i).padStart(2, '0')}`, kind: 'markdown', body: `# Note ${i}\n\nLine of note ${i}.` });
const plan = publish('Harbour plan', { 'report.md': '# Harbour plan\n\nThe quay opens in May.\n\n- Cranes\n- Rails\n' });
const alone = publish('Loose page', { 'index.html': '<!doctype html><title>Loose page</title><style>body{background:rgb(0,128,0)}</style><h1 id="t">before</h1><script>document.querySelector("#t").textContent="after";parent.postMessage("ran","*")</script>' }, '--no-thread');
publish('Red square', { 'red.png': png(64, 48, [200, 20, 20]) });
publish('Cargo table', { 'cargo.csv': 'ship,tons\nAda,120\nBea,90\n' });
await api('/api/artifacts', { title: 'Which colour', kind: 'form', payload: { fields: [{ id: 'c', type: 'choice', label: 'Pick a colour', options: ['Teal', 'Ochre'] }] } });

async function app(t, size, address = '#/library', { clock = false } = {}) {
  const page = await browser.newPage({ ...sizes[size], serviceWorkers: 'block' });
  // The clock of Playwright needs scripts in each frame. Here later() runs the timers of half a day.
  // The time of day stays, as after a correction of the clock.
  if (clock) {
    await page.addInitScript(() => {
      const { setTimeout } = window, long = [];
      window.setTimeout = (run, wait, ...rest) => (wait > 3_600_000 ? long.push(run) : setTimeout(run, wait, ...rest));
      window.later = () => long.splice(0).forEach((run) => run());
    });
  }
  page.setDefaultTimeout(12_000);
  const errors = [];
  page.on('pageerror', (error) => { if (!cancelledFetch(error) && !/Service Worker is disabled|cancelled|Load failed/.test(error.message)) errors.push(error.message); });
  t.after(async () => { await page.close(); assert.deepEqual(errors, []); });
  const folder = process.env.POSTBOX_WEB_DIR;
  if (folder) {
    await page.route(/\/src\/[a-z-]+\.js(?:\?|$)/, (route) => route.fulfill({
      path: join(folder, 'src', new URL(route.request().url()).pathname.split('/').pop()), contentType: 'text/javascript' }));
  }
  const asked = [];
  page.on('request', (request) => { const url = new URL(request.url()); if (url.pathname === '/api/library') asked.push(url.search); });
  await page.goto(hub.origin);
  await page.locator('#password-input').fill(password);
  await page.getByRole('button', { name: 'Sign in' }).click();
  await page.locator('#password-input').waitFor({ state: 'detached' });
  if (address) await page.goto(`${hub.origin}/${address}`);
  await page.locator('html:not([data-startup]), html[data-startup=ready]').waitFor();
  const card = (name) => page.locator('.card', { hasText: name }).first();
  return {
    page, asked, card,
    press: (locator) => (sizes[size].hasTouch ? locator.tap() : locator.click()),
    at: () => new URL(page.url()).hash,
    reach: (address) => page.waitForFunction((to) => location.hash === to, address),
    chip: (name) => page.locator('.library-type', { hasText: name }),
    titles: () => page.locator('.card-title').allTextContents(),
  };
}
const fits = (page) => page.evaluate(() => {
  const wide = [...document.querySelectorAll('.library, .library-grid, .card')].filter((node) => node.getBoundingClientRect().right > innerWidth + 1 || node.getBoundingClientRect().left < -9);
  return document.documentElement.scrollWidth <= innerWidth && !wide.length;
});

for (const size of ['iPhone', 'iPad', 'Mac']) {
  test(`the grid shows each artifact by its content on the ${size}`, async (t) => {
    const { page, asked, card, press, at, reach } = await app(t, size, '#/mail/artifacts');
    await page.waitForTimeout(600); // The event stream opens and refreshes the lists once.
    await press(page.getByRole('button', { name: 'Show as grid' }));
    await reach('#/library');
    await card('Harbour plan').locator('.mini-li', { hasText: 'Cranes' }).waitFor();
    assert.equal(asked.length, 1, 'one request opens the grid');
    assert.match(await page.title(), /^Artifacts/);
    assert.deepEqual(await card('Which colour').locator('.mini-q, .mini-o').allTextContents(), ['Pick a colour', 'Teal', 'Ochre']);
    assert.equal(await card('Cargo table').locator('.mini-tr').first().locator('span').count(), 2);
    await page.waitForFunction(() => [...document.querySelectorAll('.card-picture')].some((image) => image.naturalWidth === 64));
    assert.ok(await fits(page));

    // The page itself, at the width of the card, without its scripts.
    const frame = card('Loose page').locator('iframe');
    await frame.waitFor();
    assert.equal(await frame.getAttribute('sandbox'), '');
    const view = await card('Loose page').locator('.card-view').boundingBox(), shown = await frame.boundingBox();
    assert.ok(Math.abs(view.width - shown.width) < 2, `${view.width} ${shown.width}`);
    const inside = await (await frame.elementHandle()).contentFrame();
    await inside.locator('h1').waitFor();
    assert.equal(await inside.locator('h1').textContent(), 'before');

    // The grid is the choice of the reader until the list is.
    await page.reload();
    await card('Harbour plan').waitFor();
    assert.equal(at(), '#/library');
    await press(page.getByRole('button', { name: 'Show as list' }));
    await reach('#/mail/artifacts');
    await page.locator('.thread-row-main', { hasText: 'Harbour plan' }).filter({ visible: true }).waitFor();
  });

  test(`a card opens and Back returns to the same place on the ${size}`, async (t) => {
    const { page, card, press, at, reach } = await app(t, size);
    await card('Loose page').waitFor();
    await press(card('Loose page'));
    await reach(`#/artifact/${alone.id}`);
    await page.locator('.standalone-artifact-detail iframe').waitFor();
    // A phone has no tabs next to a page.
    if (size !== 'iPhone') await page.locator('button[aria-current="page"]:visible', { hasText: 'Artifacts' }).first().waitFor();
    await page.goBack();
    await reach('#/library');
    await press(card('Harbour plan'));
    await reach(`#/thread/${plan.thread}`);
    await page.goBack();
    await card('Harbour plan').waitFor();
    assert.equal(at(), '#/library');

    // Below the first answer of the hub.
    await page.locator('.library-end').scrollIntoViewIfNeeded();
    await card('Note 05').waitFor();
    await page.waitForTimeout(300); // The scroll of the driver can go on after its promise.
    await card('Note 08').evaluate((node) => node.scrollIntoView({ block: 'center' }));
    await page.waitForTimeout(300);
    const top = () => card('Note 08').evaluate((node) => Math.round(node.getBoundingClientRect().top));
    const before = await top();
    await press(card('Note 08'));
    await page.waitForFunction(() => location.hash !== '#/library');
    await page.waitForTimeout(300);
    await page.goBack();
    await card('Note 08').waitFor();
    await page.waitForTimeout(500);
    assert.ok(Math.abs(await top() - before) <= 2, `${before} became ${await top()}`);
  });
}

test('a type and words choose what the grid shows', async (t) => {
  const { page, card, press, chip, reach, titles, asked } = await app(t, 'iPad');
  await card('Harbour plan').waitFor();
  assert.deepEqual(await page.locator('.library-type').allTextContents(), ['All75', 'Documents71', 'Pages1', 'Forms1', 'Images1', 'Data1']);
  await press(chip('Pages'));
  await reach('#/library/page');
  await page.waitForFunction(() => document.querySelectorAll('.card').length === 1);
  assert.deepEqual(await titles(), ['Loose page']);
  assert.equal(await chip('Pages').getAttribute('aria-pressed'), 'true');
  await page.goBack();
  await reach('#/library');
  await card('Harbour plan').waitFor();

  const find = page.getByLabel('Filter by title or agent');
  await find.pressSequentially('note 1', { delay: 20 });
  await page.waitForFunction(() => document.querySelectorAll('.card').length === 16);
  assert.ok((await titles()).every((title) => /^Note \d\d$/.test(title)));
  assert.equal(await chip('All').textContent(), 'All16');
  const count = asked.length;
  await find.fill('zzz');
  await page.getByText('Nothing matches “zzz”.').waitFor();
  assert.equal(asked.length, count + 1);
  await find.fill('');
  await card('Harbour plan').waitFor();
  await page.evaluate(() => { location.hash = '#/library/video'; });
  await page.getByText('No videos yet.').waitFor();
});

test('every artifact is on the grid one time when the reader comes to its end', async (t) => {
  const { page, titles, card } = await app(t, 'iPhone');
  await card('Harbour plan').waitFor();
  for (let i = 0; i < 40 && await page.locator('.card').count() < 75; i += 1) {
    await page.locator('.library-end').scrollIntoViewIfNeeded();
    await page.waitForTimeout(100);
  }
  const all = await titles();
  assert.equal(all.length, 75);
  assert.equal(new Set(all).size, 75);
  assert.deepEqual(all.slice(-2), ['Note 02', 'Note 01']);
});

test('a new artifact and a read thread change the grid while it is open', async (t) => {
  const { page, card, press } = await app(t, 'iPad');
  await card('Harbour plan').waitFor();
  const kept = await card('Loose page').locator('iframe').elementHandle();
  const fresh = publish('Fresh report', { 'report.md': '# Fresh report\n\nNew text.\n' });
  await card('Fresh report').locator('.mini-p', { hasText: 'New text.' }).waitFor();
  await card('Fresh report').locator('.unread-dot:not([hidden])').waitFor();
  assert.equal(await kept.evaluate((node) => node.isConnected), true, 'the frame of another card did not load again');
  await press(card('Fresh report'));
  await page.waitForFunction((to) => location.hash === to, `#/thread/${fresh.thread}`);
  await page.locator('.thread-detail').waitFor();
  await page.waitForTimeout(500);
  await page.goBack();
  await card('Fresh report').locator('.unread-dot[hidden]').waitFor({ state: 'attached' });
  await api(`/api/threads/${fresh.thread}/trash`, {});
  await card('Fresh report').waitFor({ state: 'detached' });
});

test('a failed answer says so, and the button asks again', async (t) => {
  const { page, card, press } = await app(t, 'iPhone', '#/mail/inbox');
  await page.waitForTimeout(600);
  let refuse = true;
  await page.route((url) => url.pathname === '/api/library', (route) => (refuse ? route.fulfill({ status: 500, json: { error: 'no' } }) : route.continue()));
  await page.evaluate(() => { location.hash = '#/library/page'; });
  await page.getByText('The artifacts did not load.').waitFor();
  refuse = false;
  await press(page.getByRole('button', { name: 'Try again' }));
  await card('Loose page').waitFor();
  assert.equal(await page.getByText('The artifacts did not load.').isVisible(), false);
  // A failed update keeps the cards. There is no next page here, and the button still asks.
  refuse = true;
  await page.evaluate(() => { location.hash = '#/settings'; });
  await page.getByRole('heading', { name: 'Keyboard shortcuts' }).waitFor();
  await page.goBack();
  await page.getByText('The artifacts did not load.').waitFor();
  assert.equal(await card('Loose page').isVisible(), true);
  refuse = false;
  await page.getByRole('button', { name: 'Try again' }).focus();
  await page.keyboard.press('Enter');
  await page.getByText('The artifacts did not load.').waitFor({ state: 'hidden' });
  assert.equal(await page.evaluate(() => document.activeElement.className), 'library-results');
});

test('the keyboard keeps its place when the grid changes', async (t) => {
  const { page, card, chip, reach } = await app(t, 'Mac');
  const focus = () => page.evaluate(() => document.activeElement.textContent || document.activeElement.className);
  await card('Loose page').waitFor();
  await page.waitForTimeout(600);
  await chip('Documents').focus();
  await page.keyboard.press('Enter');
  await reach('#/library/document');
  await card('Harbour plan').waitFor();
  assert.match(await focus(), /^Documents/);
  // A new type changes the row of types, and an update moves the card that has the focus.
  await chip('All').click();
  await reach('#/library');
  await card('Cargo table').focus();
  const film = publish('Harbour sound', { 'horn.wav': Buffer.concat([Buffer.from('RIFF'), Buffer.alloc(64)]) });
  await chip('Audio').waitFor();
  assert.match(await focus(), /Cargo table/);
  publish('Harbour plan', { 'report.md': '# Harbour plan\n\nThe quay opens in June.\n' }, '--update', plan.id);
  await card('Harbour plan').locator('.mini-p', { hasText: 'June' }).waitFor();
  assert.match(await focus(), /Cargo table/);
  // A chip that goes away leaves the focus in the grid.
  await chip('Audio').focus();
  await api(`/api/threads/${film.thread}/trash`, {});
  await chip('Audio').waitFor({ state: 'detached' });
  assert.equal(await page.evaluate(() => document.activeElement.className), 'library-results');

  const find = page.getByLabel('Filter by title or agent');
  await find.fill('cargo');
  await page.waitForFunction(() => document.querySelectorAll('.card').length === 1);
  await page.keyboard.press('Escape');
  await page.waitForFunction(() => document.querySelectorAll('.card').length > 1);
  assert.equal(await find.inputValue(), '');
  assert.equal(await page.evaluate(() => location.hash), '#/library');
});

test('a page in a card follows its revision, and gets a new link before the old one ends', async (t) => {
  const { page, card } = await app(t, 'iPad', '#/mail/inbox', { clock: true });
  let link = 'first';
  await page.route((url) => url.pathname === '/api/library', async (route) => {
    const answer = await route.fetch(), body = await answer.json();
    // Each link goes to the same files with another spelling.
    for (const { id, view } of body.items) if (id === alone.id) view.base_url = view.base_url.replace('/a/', `/a/${link}/../`);
    await route.fulfill({ response: answer, json: body });
  });
  await page.evaluate(() => { location.hash = '#/library'; });
  const heading = async (text, name) => {
    await page.waitForFunction((source) => document.querySelector('.card iframe')?.getAttribute('src').includes(source), `/a/${name}/`);
    await page.frameLocator('.card iframe').locator('h1', { hasText: text }).waitFor();
  };
  await heading('before', 'first');
  const kept = await page.locator('.card iframe').elementHandle();
  link = 'second';
  const note = publish('Side note', { 'report.md': '# Side note\n' });
  await card('Side note').waitFor();
  await page.waitForTimeout(300);
  assert.equal(await kept.evaluate((node) => node.isConnected), true, 'a link that works stays');
  publish('Loose page', { 'index.html': '<!doctype html><title>Loose page</title><h1>next</h1>' }, '--update', alone.id);
  await heading('next', 'second');
  // A link of the hub works for 12 to 13 hours. Nothing else happens on the hub in that time.
  link = 'third';
  await page.evaluate(() => window.later());
  await heading('next', 'third');
  await api(`/api/threads/${note.thread}/trash`, {});
});

test('a long agent name leaves the age in view, and a type label sits in the middle', async (t) => {
  const { page, card } = await app(t, 'iPad');
  await page.route((url) => url.pathname === '/api/library', async (route) => {
    const answer = await route.fetch(), body = await answer.json();
    for (const item of body.items) item.author_handle = 'an-agent-with-a-name-that-is-much-longer-than-its-card-2';
    await route.fulfill({ response: answer, json: body });
  });
  await page.reload();
  await card('Harbour plan').waitFor();
  const facts = await page.evaluate(() => {
    const box = (node) => node.getBoundingClientRect(), card = document.querySelector('.card');
    const chip = document.querySelector('.library-type'), text = document.createRange();
    text.selectNodeContents(chip.firstChild);
    const age = card.querySelector('.card-age');
    return { age: age.textContent, inside: box(age).right <= box(card).right + 1, cut: card.querySelector('.card-by').scrollWidth > card.querySelector('.card-by').clientWidth,
      off: Math.abs((box(text).top + box(text).bottom) / 2 - (box(chip).top + box(chip).bottom) / 2) };
  });
  assert.match(facts.age, /\S/);
  assert.deepEqual([facts.inside, facts.cut], [true, true]);
  assert.ok(facts.off <= 1.5, `${facts.off} px from the middle`);
});

test('the next cards load before the reader comes to the end', async (t) => {
  const { page, card } = await app(t, 'Mac');
  await card('Harbour plan').waitFor();
  await page.waitForTimeout(300);
  assert.equal(await page.locator('.card').count(), 60);
  await page.evaluate(() => { const pane = document.querySelector('#detail-pane'); pane.scrollTop = pane.scrollHeight - pane.clientHeight - 500; });
  await page.waitForFunction(() => document.querySelectorAll('.card').length > 60);
});

test('the grid needs a sign-in and leaves nothing after a sign-out', async (t) => {
  assert.equal((await fetch(`${hub.origin}/api/library`)).status, 401);
  const { page, card } = await app(t, 'iPad');
  await card('Harbour plan').waitFor();
  await page.route((url) => url.pathname.startsWith('/api/'), (route) => route.fulfill({ status: 401, json: { error: 'signed out' } }));
  publish('One more', { 'report.md': '# One more\n' });
  await page.locator('.auth-gate').waitFor();
  assert.equal(await page.locator('.card').count(), 0);
});
