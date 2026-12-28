// What happens to an open file when something else happens: a new revision, a message, the end of a
// session or of a link, the Back button.
//   cargo build -p postbox-cli && node --test web/test/stage_flows_webkit.mjs
// Set WEBKIT_MEDIA=1 when the WebKit build can decode sound.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { pdf, png } from './sample_files.mjs';
import { devicesUnderTest, home, open, password, post, publish, signedIn } from './stage_hub.mjs';

const pageWith = (word) => ({ 'index.html': `<!doctype html><meta name="viewport" content="width=device-width"><h1>${word}</h1><button id="more" style="font-size:40px">0</button><script>more.onclick = () => { more.textContent = Number(more.textContent) + 1; };</script>` });
const inside = (page) => page.locator('iframe.stage-frame').contentFrame();
const word = (page, text) => inside(page).getByRole('heading', { name: text, exact: true }).waitFor();
const isFull = (page) => page.locator('dialog.stage').evaluate((n) => n.matches(':modal'));
const enter = async (page) => { await page.locator('.stage-full-btn').tap(); await page.locator('dialog.stage:modal').waitFor(); };
const layers = (page) => page.evaluate(() => history.state?.postboxLayers?.length || 0);

test('a thread with posts never says that it has none while they load', async (t) => {
  const { page } = await signedIn(t, 'iPhone');
  const made = publish('note', { 'report.md': '# Note' });
  await post(made.thread, 'The first post');
  let answer; const held = new Promise((done) => { answer = done; });
  await page.route('**/api/threads/*/timeline*', async (route) => { await held; await route.continue(); });
  await page.evaluate((to) => { location.hash = to; }, `#/thread/${made.thread}`);
  const stream = page.locator('#forum-stream');
  await stream.getByText('Loading posts').waitFor();
  assert.equal(await stream.getByText('No posts yet.').isVisible(), false);
  assert.equal(await stream.getAttribute('aria-busy'), 'true');
  answer();
  await stream.getByText('The first post').waitFor();
  assert.equal(await stream.getByText('Loading posts').isVisible(), false);
  assert.equal(await stream.getAttribute('aria-busy'), null);
});

test('posts that do not load say so, and load after a press', async (t) => {
  const { page } = await signedIn(t, 'iPhone');
  const made = publish('note', { 'report.md': '# Note' });
  await post(made.thread, 'The first post');
  let broken = true;
  await page.route('**/api/threads/*/timeline*', (route) => (broken ? route.fulfill({ status: 500, body: 'no' }) : route.continue()));
  await page.evaluate((to) => { location.hash = to; }, `#/thread/${made.thread}`);
  const stream = page.locator('#forum-stream');
  await stream.getByText('The posts did not load.').waitFor();
  assert.equal(await stream.getByText('Loading posts').isVisible(), false);
  assert.equal(await stream.getAttribute('aria-busy'), null);
  await page.waitForTimeout(500);
  assert.ok(await stream.getByRole('button', { name: 'Try again' }).isVisible());
  // The app can also try again by itself, so the hub answers only from the press on.
  await page.exposeFunction('nowWorks', () => { broken = false; });
  await stream.getByRole('button', { name: 'Try again' }).evaluate((button) => button.addEventListener('click', (event) => {
    if (button.dataset.ready) return;
    event.stopImmediatePropagation();
    void globalThis.nowWorks().then(() => { button.dataset.ready = '1'; button.click(); });
  }, { capture: true }));
  await stream.getByRole('button', { name: 'Try again' }).tap();
  await stream.getByText('The first post').waitFor();
  assert.equal(await stream.getByText('The posts did not load.').isVisible(), false);
});

test('F opens and closes full screen, and stays a letter in a text field', async (t) => {
  const { page } = await signedIn(t, 'iPad');
  const made = publish('runs', { 'runs.csv': 'name,score\nfirst,1\nsecond,2\n' });
  await open(page, made.id);
  await page.locator('.stage td').first().waitFor();
  await page.keyboard.press('f');
  await page.locator('dialog.stage:modal').waitFor();
  const filter = page.locator('.stage input').first();
  await filter.focus();
  await page.keyboard.press('f');
  assert.equal(await filter.inputValue(), 'f');
  assert.equal(await isFull(page), true);
  await page.locator('dialog.stage').focus();
  await page.keyboard.press('f');
  await page.locator('dialog.stage:not(:modal)').waitFor();
  assert.equal(await layers(page), 0);
  await filter.focus();
  await page.keyboard.press('f');
  assert.equal(await isFull(page), false);
  await page.keyboard.press('Meta+k');
  await page.locator('#palette-input').waitFor();
  await page.locator('#palette-close-btn').focus(); // Not a text field, so only the search itself stops the key.
  await page.keyboard.press('f');
  assert.equal(await isFull(page), false, 'the search is above the reader');
  await page.locator('#palette-close-btn').tap();
  await page.evaluate(() => window.dispatchEvent(new Event('keydown'))); // Autofill sends a key event without a key.
});

test('a new revision closes the menu, and the next menu names what the file can show', async (t) => {
  const { page } = await signedIn(t, 'iPad');
  const folder = (text) => ({ 'README.md': `# ${text}\n`, 'data.csv': 'a\n1\n' });
  const made = publish('guide', folder('Guide one'));
  await open(page, made.id);
  const stage = page.locator('.stage');
  const more = page.locator('.thread-more-btn').filter({ visible: true });
  const item = (name) => page.getByRole('menuitem', { name });
  await stage.getByRole('heading', { name: 'Guide one' }).waitFor();
  await more.tap();
  await item('Show source').tap();
  await stage.locator('.code-line', { hasText: 'Guide one' }).waitFor();
  await more.tap();
  await item('Show document').waitFor();
  publish('guide', folder('Guide two'), '--update', made.id);
  await stage.getByRole('heading', { name: 'Guide two' }).waitFor();
  await item('Show document').waitFor({ state: 'detached' });

  await more.tap();
  await item('Show source').waitFor();
  publish('guide', { ...folder('Guide three'), 'index.html': '<!doctype html><title>Guide</title><p>A page</p>' }, '--update', made.id);
  await page.locator('.stage[data-viewer=page]').waitFor();
  await item('Show source').waitFor({ state: 'detached' });
  await more.tap();
  await item('Copy link').waitFor();
  assert.equal(await item(/^Show (source|document)/).count(), 0, 'a page has no source view');
});

test('posts show when the artifact of their thread does not load', async (t) => {
  const { page } = await signedIn(t, 'iPhone');
  const made = publish('note', { 'report.md': '# Note' });
  await post(made.thread, 'The first post');
  await page.route(`**/api/artifacts/${made.id}*`, (route) => route.fulfill({ status: 500, body: 'no' }));
  await page.evaluate((to) => { location.hash = to; }, `#/thread/${made.thread}`);
  await page.locator('#forum-stream').getByText('The first post').waitFor();
  assert.equal(await page.locator('#forum-stream').getAttribute('aria-busy'), null);
});

for (const profile of Object.keys(devicesUnderTest)) {
  test(`${profile}: an older revision stays open when a message arrives`, async (t) => {
    const { page } = await signedIn(t, profile);
    const made = publish('site', pageWith('one'));
    publish('site', pageWith('two'), '--update', made.id);
    await open(page, made.id);
    await word(page, 'two');
    const more = page.locator('.thread-more-btn').filter({ visible: true });
    await more.tap();
    await page.getByRole('menuitemradio', { name: 'Revision 1' }).tap();
    await word(page, 'one');
    await post(made.thread, 'A new message');
    await page.waitForTimeout(3000);
    await word(page, 'one');
    await more.tap();
    assert.equal((await page.locator('[role=menuitemradio][aria-checked=true]').innerText()).trim(), 'Revision 1');
    await page.getByRole('menuitemradio', { name: 'Revision 2, latest' }).tap();
    await word(page, 'two');
  });

  test(`${profile}: a slow older revision does not replace a file that was opened again`, async (t) => {
    const { page } = await signedIn(t, profile);
    const made = publish('site', pageWith('one'));
    publish('site', pageWith('two'), '--update', made.id);
    await open(page, made.id);
    await word(page, 'two');
    const slow = Promise.withResolvers();
    const asked = Promise.withResolvers();
    await page.route((url) => url.pathname === `/api/artifacts/${made.id}` && url.searchParams.get('rev') === '1', async (route) => {
      asked.resolve();
      await slow.promise;
      await route.fallback();
    });
    await page.locator('.thread-more-btn').filter({ visible: true }).tap();
    await page.getByRole('menuitemradio', { name: 'Revision 1' }).tap();
    await asked.promise;
    await page.evaluate(() => { location.hash = '#/settings'; });
    await page.locator('.stage').waitFor({ state: 'detached' });
    await open(page, made.id);
    await word(page, 'two');
    const answered = page.waitForResponse((res) => new URL(res.url()).searchParams.get('rev') === '1');
    slow.resolve();
    await (await answered).finished();
    await page.waitForTimeout(500);
    await word(page, 'two');
  });

  test(`${profile}: a new revision waits while the file is in full screen`, async (t) => {
    const { page, shot } = await signedIn(t, profile);
    const made = publish('site', pageWith('one'));
    await open(page, made.id);
    await enter(page);
    await inside(page).locator('#more').tap();
    publish('site', pageWith('two'), '--update', made.id);
    const offer = page.getByRole('button', { name: 'Show revision 2' });
    await offer.waitFor();
    await shot('offer');
    assert.equal(await inside(page).locator('#more').innerText(), '1', 'the page keeps its state');
    assert.equal(await isFull(page), true);
    await offer.tap();
    await word(page, 'two');
    assert.equal(await isFull(page), true);
    assert.equal(await offer.count(), 0);
    await page.goBack();
    await page.locator('dialog.stage:not(:modal)').waitFor();
    // In the reader, an idle page shows the new revision at once.
    publish('site', pageWith('three'), '--update', made.id);
    await word(page, 'three');
  });

  test(`${profile}: a file without a thread also gets its new revision`, async (t) => {
    const { page } = await signedIn(t, profile);
    const made = publish('loose', pageWith('one'), '--no-thread');
    await open(page, made.id);
    await word(page, 'one');
    publish('loose', pageWith('two'), '--update', made.id);
    await word(page, 'two');
    await enter(page);
    publish('loose', pageWith('three'), '--update', made.id);
    const accept = page.getByRole('button', { name: 'Show revision 3' });
    await accept.waitFor();
    // The line above the file names the revision that the file shows, not the one that waits.
    const facts = page.locator('.standalone-artifact-detail .meta-text').first();
    assert.match(await facts.textContent(), /Revision 2/);
    await accept.tap();
    await word(page, 'three');
    assert.match(await facts.textContent(), /Revision 3/);
    assert.equal(await isFull(page), true);
  });

  test(`${profile}: full screen works again after the session ended in full screen`, async (t) => {
    const { page, shot } = await signedIn(t, profile);
    const made = publish('site', pageWith('one'));
    await open(page, made.id);
    await enter(page);
    await page.context().clearCookies();
    await post(made.thread, 'Wake up');
    const field = page.locator('#auth-password-input, #password-input').first();
    await field.waitFor({ timeout: 20_000 });
    // The step back to the entry below the full screen ends after the field shows.
    await page.waitForFunction(() => !history.state?.postboxLayers?.length);
    await field.fill(password);
    await shot('auth');
    await page.getByRole('button', { name: 'Sign in' }).tap();
    await field.waitFor({ state: 'detached' });
    await word(page, 'one');
    await enter(page);
    await page.locator('.stage-close').tap();
    await page.locator('dialog.stage:not(:modal)').waitFor();
  });

  test(`${profile}: Back closes the picture and not the thread`, async (t) => {
    const { page, errors } = await signedIn(t, profile);
    const made = publish('views', { 'report.md': '# Views\n\nText\n\n![First](one.png)\n\n![Second](two.png)\n', 'one.png': png(800, 500, [60, 120, 200]), 'two.png': png(500, 800, [200, 90, 60]) });
    await page.evaluate((to) => { location.hash = to; }, `#/thread/${made.thread}`);
    const picture = page.locator('.md-figure-img').first();
    const box = page.locator('dialog.lightbox');
    const address = page.url();
    for (const leave of [() => page.goBack(), () => page.locator('.lightbox-close').tap(), () => page.keyboard.press('Escape')]) {
      await picture.tap();
      await box.locator('.is-ready').waitFor();
      assert.equal(await layers(page), 1);
      await leave();
      await box.waitFor({ state: 'detached' });
      await page.waitForFunction(() => !history.state?.postboxLayers?.length);
      assert.equal(page.url(), address);
      assert.ok(await picture.isVisible());
    }
    // A notification opens another thread: the picture does not stay above it.
    const other = publish('site', pageWith('one'));
    await picture.tap();
    await box.locator('.is-ready').waitFor();
    await open(page, other.id);
    assert.equal(await box.count(), 0);
    assert.deepEqual(errors, []);
  });

  test(`${profile}: Back works at the first press after a reload in full screen`, async (t) => {
    const { page } = await signedIn(t, profile);
    const made = publish('site', pageWith('one'));
    await open(page, made.id);
    await word(page, 'one');
    const address = page.url();
    await enter(page);
    await page.reload();
    await word(page, 'one');
    await page.waitForFunction(() => !history.state?.postboxLayers?.length);
    await enter(page);
    assert.equal(await layers(page), 1);
    await page.goBack();
    await page.locator('dialog.stage:not(:modal)').waitFor();
    assert.equal(page.url(), address);
    assert.equal(await layers(page), 0);
    await page.goBack();
    await page.waitForFunction((from) => location.href !== from, address);
  });

  test(`${profile}: a picture above a file in full screen closes first`, async (t) => {
    const { page } = await signedIn(t, profile);
    const made = publish('manual', { 'README.md': '# Manual\n\n![View](one.png)\n', 'one.png': png(800, 500, [60, 120, 200]) });
    await open(page, made.id);
    await page.locator('.stage .md-figure-img').waitFor();
    await enter(page);
    await page.locator('.stage .md-figure-img').tap();
    const box = page.locator('dialog.lightbox');
    await box.locator('.is-ready').waitFor();
    assert.equal(await layers(page), 2);
    await page.locator('.lightbox-close').tap();
    await box.waitFor({ state: 'detached' });
    await page.waitForFunction(() => history.state?.postboxLayers?.length === 1);
    assert.equal(await isFull(page), true, 'the file stays in full screen');
    await page.goBack();
    await page.locator('dialog.stage:not(:modal)').waitFor();
    assert.equal(await layers(page), 0);
  });
}

test('the search opens above a document in full screen', async (t) => {
  const { page } = await signedIn(t, 'iPad');
  const made = publish('paper', { 'paper.pdf': pdf(['One', 'Two']) });
  await open(page, made.id);
  await inside(page).locator('html[data-state="ready"]').waitFor({ timeout: 25_000 });
  await enter(page);
  await inside(page).locator('#pages').click();
  await page.keyboard.press('Meta+k');
  const field = page.locator('#palette-input');
  await field.waitFor();
  await page.waitForTimeout(500);
  const [reachable, focused] = await field.evaluate((n) => { const r = n.getBoundingClientRect(); return [n.contains(document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2)), document.activeElement === n]; });
  assert.deepEqual([reachable, focused], [true, true]);
});

const ends = { text: ['code', { 'tool.py': 'def answer():\n    return 42\n' }], pdf: ['paper', { 'paper.pdf': pdf(['One']) }], table: ['runs', { 'runs.csv': 'a,b\n1,2\n' }] };
const film = join(home, 'short.mp4');
if (process.env.WEBKIT_MEDIA && spawnSync('ffmpeg', ['-v', 'error', '-y', '-f', 'lavfi', '-i', 'testsrc2=size=320x240:rate=30:duration=3', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-movflags', '+faststart', film]).status === 0) ends.video = ['film', { 'f.mp4': readFileSync(film) }];

for (const [kind, [name, files]] of Object.entries(ends)) {
  test(`${kind}: a link that ends while the app is open is renewed once`, async (t) => {
    const { page } = await signedIn(t, 'iPad');
    const made = publish(name, files);
    // The link has ended, as after a night with the app open, until the app asks for a new one.
    let renewed = 0;
    page.on('request', (request) => { if (request.url().endsWith(`/api/artifacts/${made.id}?rev=1`)) renewed += 1; });
    await page.route(/\/a\/[^/]+\/[^~]/, (route) => (renewed ? route.continue() : route.fulfill({ status: 410, body: 'ended', headers: { 'access-control-allow-origin': '*' } })));
    await open(page, made.id);
    const stage = page.locator('dialog.stage');
    if (kind === 'text') await stage.locator('.code-line', { hasText: 'return 42' }).waitFor();
    if (kind === 'table') { await stage.locator('td', { hasText: '2' }).first().waitFor(); assert.equal(await stage.locator('.tool-label').innerText(), '1 row'); }
    if (kind === 'pdf') await inside(page).locator('html[data-state="ready"]').waitFor({ timeout: 25_000 });
    if (kind === 'video') await page.waitForFunction(() => document.querySelector('.stage video')?.readyState > 0);
    assert.equal(await stage.locator('.viewer-note').count(), 0);
    assert.equal(renewed, 1);
  });
}

test('a file that is gone says so, and does not ask again and again', async (t) => {
  const { page } = await signedIn(t, 'iPad');
  const made = publish(...ends.text);
  let asked = 0;
  await page.route(/\/a\/[^/]+\/[^~]/, (route) => { asked += 1; return route.fulfill({ status: 410, body: 'ended' }); });
  await open(page, made.id);
  await page.locator('.viewer-note', { hasText: 'link to this file has ended' }).waitFor();
  await page.waitForTimeout(1000);
  assert.ok(asked <= 2, String(asked));
});
