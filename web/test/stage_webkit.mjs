// The full path of an artifact: publish it with the CLI to a real hub, then open it in WebKit.
//   cargo build -p postbox-cli && node --test web/test/stage_webkit.mjs
// Set STAGE_SHOTS to save a screenshot of each stage. Set WEBKIT_MEDIA=1 when the WebKit build can
// decode sound: without its plugins, a media element stops the engine.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { glb, pdf, png, wav } from './sample_files.mjs';
import { devicesUnderTest, fitsPage, home, hub, open, publish, signedIn } from './stage_hub.mjs';

const site = {
  'index.html': `<!doctype html><meta name="viewport" content="width=device-width"><title>Site</title><link rel="stylesheet" href="look/site.css">
    <h1>Site</h1><button id="more">0</button> <a id="top" href="https://example.invalid/away" target="_top">Leave</a> <a id="hash" href="#end">End</a><p id="end">End</p><script type="module" src="app.js"></script>`,
  'look/site.css': 'body { margin: 0; padding: 20px; background: rgb(12, 34, 56); color: white; font: 20px system-ui } button { min-width: 88px; min-height: 60px }',
  'app.js': `const button = document.querySelector('#more');
    button.addEventListener('click', () => { button.textContent = Number(button.textContent) + 1; });
    const attempt = async (run) => { try { return String(await run()); } catch (error) { return 'refused'; } };
    const seen = {
      parent: await attempt(() => parent.document.title),
      cookie: await attempt(() => document.cookie),
      store: await attempt(() => localStorage.length),
      hub: await attempt(() => fetch('${hub.origin}/api/threads', { credentials: 'include' }).then((r) => r.status)),
      own: await attempt(() => fetch('data.json').then((r) => r.json()).then((d) => d.answer)),
    };
    document.body.dataset.seen = JSON.stringify(seen);`,
  'data.json': '{"answer":42}',
};
const page_ = publish('site', site);

for (const profile of Object.keys(devicesUnderTest)) {
  test(`${profile}: a page runs its own files and cannot reach the hub`, async (t) => {
    const { page, errors, shot } = await signedIn(t, profile);
    const away = [];
    await page.route((url) => url.origin !== hub.origin, (route) => { away.push(route.request().url()); return route.abort(); });
    await open(page, page_.id);
    const inside = page.locator('iframe.stage-frame').contentFrame();
    const seen = JSON.parse(await inside.locator('body[data-seen]').getAttribute('data-seen'));
    assert.deepEqual(seen, { parent: 'refused', cookie: 'refused', store: 'refused', hub: 'refused', own: '42' });
    assert.equal(await inside.locator('body').evaluate((n) => getComputedStyle(n).backgroundColor), 'rgb(12, 34, 56)');
    await inside.locator('#more').tap();
    assert.equal(await inside.locator('#more').innerText(), '1');
    assert.ok(await fitsPage(page));
    await shot('page');

    // Full screen covers the screen, keeps the page alive, and closes in three ways.
    const address = page.url();
    const stage = page.locator('dialog.stage');
    const isFull = () => stage.evaluate((n) => n.matches(':modal'));
    const enter = async () => { await page.locator('.stage-full-btn').tap(); await page.waitForFunction(() => document.querySelector('dialog.stage').matches(':modal')); };
    const left = () => page.waitForFunction(() => !document.querySelector('dialog.stage').matches(':modal') && !history.state?.postboxLayers?.length);
    await enter();
    const box = await stage.boundingBox();
    const view = page.viewportSize();
    assert.deepEqual([box.x, box.y, Math.round(box.width), Math.round(box.height)], [0, 0, view.width, view.height]);
    assert.equal(await inside.locator('#more').innerText(), '1', 'full screen must not load the page again');
    await shot('page-full');
    await page.locator('.stage-close').tap();
    await left();
    await enter();
    await page.keyboard.press('Escape');
    await left();
    await enter();
    await page.goBack();
    await left();
    assert.equal(page.url(), address);

    // A page adds history entries of its own. Close still returns to the reader.
    await enter();
    await inside.locator('#hash').tap();
    await page.locator('.stage-close').tap();
    await left();
    assert.equal(await isFull(), false);
    assert.equal(page.url(), address);

    await inside.locator('#top').tap();
    await page.waitForTimeout(200);
    assert.equal(page.url(), address, 'a page cannot move the app away');
    assert.deepEqual(away, []);
    for (const error of errors.splice(0)) assert.match(error, /sandboxed|sandbox|access control|Content Security Policy|not allowed/i);
  });
}

const report = publish('report', {
  'report.md': '# Two pictures\n\n![First view](one.png)\n\nText between the pictures.\n\n![Second view](two.png)\n\n[Numbers](data.csv)\n',
  'one.png': png(800, 500, [60, 120, 200]), 'two.png': png(500, 800, [200, 90, 60]), 'data.csv': 'a,b\n1,2\n',
});
const notes = publish('notes', {
  'README.md': '# Read me first\n\nThe [second page](docs/more.md) has the picture.\n', 'loose.csv': 'a\n1\n',
  'docs/more.md': '# More\n\n![A view](../pics/view.png)\n\n[Back](../README.md)\n', 'pics/view.png': png(640, 400, [120, 80, 180]),
});
const alone = {
  page: publish('alone', { 'index.html': '<!doctype html><title>Alone</title><p>Alone</p>' }, '--no-thread'),
  document: publish('paper', { 'report.md': '# Alone\n\nOne line.\n' }, '--no-thread'),
};
const kinds = {
  image: [publish('photo', { 'photo.png': png(1600, 1000, [40, 150, 110]) }), async (stage) => {
    await stage.locator('.viewer-image.is-ready').waitFor();
    assert.equal(await stage.locator('.viewer-picture').evaluate((n) => n.naturalWidth), 1600, 'the original size arrives');
  }],
  table: [publish('table', { 'runs.csv': `name,score\n${Array.from({ length: 3000 }, (_, i) => `"run, ${i}",${i}`).join('\n')}\n` }), async (stage) => {
    await stage.locator('td', { hasText: 'run, 0' }).first().waitFor();
    assert.ok(await stage.locator('tr').count() < 400, 'a long table draws only the rows in view');
  }],
  text: [publish('code', { 'tool.py': 'def answer():\n    return 42  # the answer\n' }), async (stage) => {
    await stage.locator('.code-line', { hasText: 'return 42' }).waitFor();
  }],
  model: [publish('cube', { 'cube.glb': glb() }), async (stage) => {
    await stage.locator('iframe').contentFrame().locator('html[data-state="ready"]').waitFor({ timeout: 25_000 });
  }],
  pdf: [publish('paper', { 'paper.pdf': pdf(['Postbox', 'One page']) }), async (stage) => {
    const paper = stage.locator('iframe').contentFrame();
    await paper.locator('html[data-state="ready"]').waitFor({ timeout: 25_000 });
    await paper.locator('.textLayer', { hasText: 'One page' }).waitFor();
  }],
  folder: [publish('mixed', { 'notes.txt': 'Plain notes', 'deep/pic.png': png(300, 200, [90, 90, 200]), 'deep/data.csv': 'x\n1\n' }), async (stage) => {
    assert.equal(await stage.locator('.file-card').count(), 3);
    await stage.locator('.file-card', { hasText: 'notes.txt' }).tap();
    await stage.locator('.code-line', { hasText: 'Plain notes' }).waitFor();
  }],
};
if (process.env.WEBKIT_MEDIA) {
  kinds.audio = [publish('tone', { 'tone.wav': wav(3) }), async (stage) => {
    await stage.locator('.audio-times', { hasText: '0:03' }).waitFor();
    await stage.locator('.audio-play').tap();
    await stage.locator('.audio-play.is-playing').waitFor();
  }];
  const film = join(home, 'film.mp4');
  const made = spawnSync('ffmpeg', ['-v', 'error', '-y', '-f', 'lavfi', '-i', 'testsrc2=size=1920x1080:rate=30:duration=4', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-movflags', '+faststart', film]);
  if (made.status === 0) {
    kinds.video = [publish('film', { 'film.mp4': readFileSync(film) }), async (stage) => {
      const video = stage.locator('video');
      await video.evaluate((n) => new Promise((done) => { if (n.readyState) done(); else n.addEventListener('loadedmetadata', done, { once: true }); }));
      assert.deepEqual(await video.evaluate((n) => [n.videoWidth, n.videoHeight, Math.round(n.duration), n.playsInline]), [1920, 1080, 4, true], 'the original file plays in place');
      // Seeking needs byte ranges from the server.
      assert.equal(await video.evaluate((n) => new Promise((done) => { n.addEventListener('seeked', () => done(Math.round(n.currentTime)), { once: true }); n.currentTime = 3; })), 3);
    }];
  }
}

for (const profile of Object.keys(devicesUnderTest)) {
  test(`${profile}: every kind of file opens in its viewer, with one tap to full screen`, async (t) => {
    const { page, shot } = await signedIn(t, profile);
    for (const [kind, [{ id }, check]] of Object.entries(kinds)) {
      await open(page, id);
      const stage = page.locator('dialog.stage');
      assert.equal(await stage.getAttribute('data-viewer'), kind);
      await check(stage);
      assert.ok(await fitsPage(page), `${kind} fits the screen`);
      await shot(kind);
      if (kind === 'pdf') assert.equal(page.workers().length, 1, 'a long document must not stop its own frame');
      await page.locator('.stage-full-btn').tap();
      await page.waitForFunction(() => document.querySelector('dialog.stage').matches(':modal'));
      await page.locator('.stage-close').tap();
      await page.waitForFunction(() => !document.querySelector('dialog.stage').matches(':modal'));
    }
  });

  test(`${profile}: the pictures of a report open in one row`, async (t) => {
    const { page, shot } = await signedIn(t, profile);
    await page.evaluate((to) => { location.hash = to; }, `#/artifact/${report.id}`);
    const first = page.locator('.md-figure-img').first();
    await page.waitForFunction(() => [...document.querySelectorAll('.md-figure-img')].filter((n) => n.complete && n.naturalWidth).length === 2 || (document.querySelectorAll('.md-figure-img')[1]?.scrollIntoView(), false));
    await first.scrollIntoViewIfNeeded();
    await first.tap();
    const box = page.locator('dialog.lightbox');
    await box.locator('.is-ready').waitFor();
    assert.match(await box.innerText(), /First view/);
    assert.match(await box.innerText(), /1 of 2/);
    await shot('lightbox');
    await page.keyboard.press('ArrowRight');
    await box.getByText('2 of 2').waitFor();
    assert.match(await box.innerText(), /Second view/);
    await page.keyboard.press('Escape');
    await box.waitFor({ state: 'detached' });
    assert.ok(await page.locator('.md-figure-img').first().isVisible());
    const numbers = page.getByRole('link', { name: 'Numbers' });
    assert.match(await numbers.getAttribute('href'), /^\/a\/[^/]+\/data\.csv$/);
  });
}

for (const profile of Object.keys(devicesUnderTest)) {
  test(`${profile}: an artifact without a thread has one title and one way back`, async (t) => {
    const { page, shot } = await signedIn(t, profile);
    for (const [name, { id }] of Object.entries(alone)) {
      await page.evaluate((to) => { location.hash = to; }, `#/artifact/${id}`);
      await page.locator(`[data-artifact-id="${id}"]`).waitFor();
      await shot(`alone-${name}`);
      const back = page.locator('#mobile-back-btn, .standalone-back-btn').filter({ visible: true });
      assert.equal(await back.count(), 1);
      assert.equal(await page.locator('#page-title, .page-title').filter({ visible: true }).count(), 0);
      await back.tap();
      await page.locator(`[data-artifact-id="${id}"]`).waitFor({ state: 'detached' });
    }
  });
}

test('a folder with a read-me opens as a document, and its links stay in the artifact', async (t) => {
  const { page, shot } = await signedIn(t, 'iPhone');
  await open(page, notes.id);
  const stage = page.locator('dialog.stage');
  const address = page.url();
  await stage.getByRole('heading', { name: 'Read me first' }).waitFor();
  assert.match(await stage.locator('.stage-file').innerText(), /4 files/);
  await shot('document');
  await stage.getByRole('link', { name: 'second page' }).tap();
  await stage.getByRole('heading', { name: 'More' }).waitFor();
  await page.waitForFunction(() => document.querySelector('.stage .md-figure-img')?.naturalWidth === 640);
  assert.match(await stage.locator('.stage-file').innerText(), /docs\/more\.md/);
  // Nothing covers the text. The menu changes between the document and its source.
  const more = page.locator('.thread-more-btn').filter({ visible: true });
  assert.equal(await stage.locator('.stage-tools').isVisible(), false);
  await more.tap();
  await page.getByRole('menuitem', { name: 'Show source' }).tap();
  await stage.locator('.code-line', { hasText: '![A view]' }).waitFor();
  await stage.getByRole('button', { name: 'Copy all' }).waitFor();
  await more.tap();
  await page.getByRole('menuitem', { name: 'Show document' }).tap();
  assert.equal(await stage.locator('.stage-tools').isVisible(), false);
  await stage.getByRole('link', { name: 'Back' }).tap();
  await stage.getByRole('heading', { name: 'Read me first' }).waitFor();
  assert.equal(page.url(), address);
});

test('a link that ended is renewed before the file loads', async (t) => {
  const { page } = await signedIn(t, 'iPhone');
  let asked = 0;
  await page.route(`**/api/artifacts/${kinds.text[0].id}{,?rev=1}`, async (route) => {
    asked += 1;
    const response = await route.fetch();
    const body = await response.json();
    if (asked === 1) { body.view.expires_at = 1; body.view.base_url = '/a/ended/'; }
    return route.fulfill({ response, json: body });
  });
  await open(page, kinds.text[0].id);
  await page.locator('.code-line', { hasText: 'return 42' }).waitFor();
  assert.equal(asked, 2);
});

test('a phone keeps the actions of a thread in reach while the thread scrolls', async (t) => {
  const { page } = await signedIn(t, 'iPhone');
  await page.evaluate((to) => { location.hash = to; }, `#/thread/${report.thread}`);
  await page.locator('.md-figure-img').first().waitFor();
  const more = page.locator('.thread-more-btn');
  assert.equal(await page.locator('#topbar-right .thread-more-btn').count(), 1);
  await page.locator('#detail-pane').evaluate((n) => { n.scrollTop = 600; });
  await more.tap();
  await page.getByRole('menuitem', { name: 'Copy link' }).waitFor();
  await page.keyboard.press('Escape');
  await page.locator('#mobile-back-btn').tap();
  assert.equal(await page.locator('#topbar-right .thread-more-btn').count(), 0, 'the list shows no actions of a thread');
});

/** The wave is a slider in a page that scrolls when the phone is on its side. Playwright has no swipe, so the events come from here. */
if (process.env.WEBKIT_MEDIA) test('iPhone: a swipe on the wave of a sound scrolls the page, and a tap or a drag to the side seeks', async (t) => {
  const { page, errors } = await signedIn(t, 'iPhone');
  await page.setViewportSize({ width: 734, height: 343 });
  await page.addInitScript(() => {
    window.queries = [];
    const { matchMedia } = window;
    window.matchMedia = (text) => { const query = matchMedia.call(window, text); if (text.includes('resolution')) window.queries.push(query); return query; };
  });
  await page.goto(`${hub.origin}/a/${publish('tone', { 'tone.wav': wav(3) }).id}`);
  await page.locator('.audio-times', { hasText: '0:03' }).waitFor();
  const wave = page.locator('.wave');
  assert.equal(await wave.evaluate((n) => getComputedStyle(n).touchAction), 'pan-y');
  const position = () => page.locator('audio').evaluate((n) => Number(n.currentTime.toFixed(1)));
  const touch = (...steps) => wave.evaluate((n, steps) => {
    // The browser captures a touch by itself, and it knows no pointer of a script.
    n.setPointerCapture = () => {};
    const box = n.getBoundingClientRect();
    for (const [type, x, y] of steps) n.dispatchEvent(new PointerEvent(type, { pointerId: 7, pointerType: 'touch', isPrimary: true, bubbles: true, clientX: box.left + x * box.width, clientY: box.top + y }));
  }, steps);
  await touch(['pointerdown', 0.5, 100], ['pointermove', 0.501, 90], ['pointercancel', 0.501, 80]);
  assert.equal(await position(), 0, 'a swipe up does not seek');
  await touch(['pointerdown', 0.1, 70], ['pointermove', 0.5, 72]);
  assert.equal(await position(), 1.5, 'a drag seeks while the finger is down');
  await touch(['pointerup', 0.8, 72], ['pointermove', 0.2, 72]);
  assert.equal(await position(), 2.4, 'and ends where the finger leaves');
  for (const end of ['pointercancel', 'lostpointercapture']) {
    await touch(['pointerdown', 0.1, 70], ['pointermove', 0.5, 72], [end, 0.5, 72], ['pointermove', 0.9, 72]);
    assert.equal(await position(), 1.5, end + ' ends the drag');
  }
  await wave.scrollIntoViewIfNeeded();
  const { width, height } = await wave.boundingBox();
  await wave.tap({ position: { x: width / 3, y: height / 2 } });
  await page.waitForFunction(() => Math.abs(document.querySelector('audio').currentTime - 1) < 0.05);

  // A window that moves to a screen with other pixels keeps its size, so only this query tells the page.
  // Each event of the sound draws the wave too. So none arrives from here on, and the frame that waits is drawn first.
  await page.evaluate(async () => {
    for (const type of ['timeupdate', 'seeked']) window.addEventListener(type, (event) => event.stopImmediatePropagation(), true);
    for (let frame = 0; frame < 2; frame += 1) await new Promise(requestAnimationFrame);
  });
  const pixels = await wave.evaluate((n) => n.width);
  for (const ratio of [2, 1]) {
    await page.evaluate((value) => { Object.defineProperty(window, 'devicePixelRatio', { value, configurable: true }); for (const query of window.queries.splice(0)) query.dispatchEvent(new Event('change')); }, ratio);
    await page.waitForFunction((width) => document.querySelector('.wave').width === width, Math.floor(pixels / 3 * ratio), { timeout: 4000 });
  }
  const left = await page.evaluateHandle(() => window.queries.splice(0));
  await page.evaluate(() => { location.hash = '#/you'; });
  await wave.waitFor({ state: 'detached' });
  assert.equal(await left.evaluate((queries) => { for (const query of queries) query.dispatchEvent(new Event('change')); return window.queries.length; }), 0, 'a closed viewer asks for no screen');
  assert.deepEqual(errors, []);
});
