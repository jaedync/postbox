// cargo build --bin postbox && node --test web/test/alerts_webkit.mjs
// A tap on an alert opens its thread or its question, whatever the page does at that time. The service worker sends
// the same messages to an open page (sw.js openAlert, push.test.mjs).
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { assertSoon, hub, open } from './live_hub.mjs';

const cards = (page) => page.locator('.flow-list > .ask');
const isApp = (url) => url.pathname === '/';
const tapAlert = (page, data) => page.evaluate((message) => navigator.serviceWorker.dispatchEvent(new MessageEvent('message', { origin: location.origin, data: message })), data);
/** The page can start its load again, and then the first request is gone. */
const goOn = (route) => route.fallback().catch((error) => { if (!/closed|already handled|intercepted|aborted/i.test(error.message)) throw error; });
const request = (id) => ({ type: 'postbox:open-thread', threadId: id });
const post = (id) => ({ type: 'postbox:open-post', threadId: id, channel: 'infra' });

async function ready(t, profile = 'iPhone 15', path = '/') {
  const h = await hub(t);
  await h.person('POST', '/api/channels', { name: 'infra', purpose: 'The hub and its machines' });
  const mira = await h.agent('mira');
  const first = await mira.post('Cache plan', 'I look at the cache.', 'infra');
  const { page } = await open(t, h, profile, path);
  await page.locator('html[data-startup=ready]').waitFor();
  await page.waitForFunction(() => globalThis.postboxChannels.ctx.threads.length === 1);
  return { h, mira, first, page };
}

async function askInWords(mira, id, words) {
  for (const step of [() => mira.run('POST', `/api/threads/${id}/command`, { action: 'claim' }), () => mira.say(id, words), () => mira.run('POST', `/api/threads/${id}/command`, { action: 'ask_human' })]) await step();
}

test('the alert of a post that the list does not have yet waits for it, and never says that it is gone', async (t) => {
  const { page, mira } = await ready(t);
  const list = Promise.withResolvers();
  await page.route('**/api/threads', async (route) => { await list.promise; await goOn(route); });
  await page.evaluate(() => {
    globalThis.said = new Set();
    new MutationObserver(() => said.add(document.querySelector('#pane-list').textContent)).observe(document.querySelector('#pane'), { childList: true, subtree: true, characterData: true });
  });
  const id = await mira.post('Disk is full', 'Look at the disk.', 'infra');
  await tapAlert(page, post(id));
  await page.locator('#pane').getByText('Loading').waitFor();
  await page.waitForTimeout(800); // The hub has the thread, and the list still does not come.
  list.resolve();
  await page.locator('#pane').getByText('Look at the disk.').waitFor();
  assert.deepEqual((await page.evaluate(() => [...said])).filter((text) => /in the trash/.test(text)), []);
  await tapAlert(page, post('00000000-0000-7000-8000-000000000000'));
  await page.locator('#pane').getByText('in the trash or does not exist').waitFor();
});

test('the alert of a question opens its card when the list of the page is older', async (t) => {
  const { h, page, mira, first } = await ready(t);
  // The page comes back from the background, and its list is from before the question.
  const old = await (await page.request.get(h.origin + '/api/threads')).text();
  let stale = true;
  await page.route('**/api/threads', (route) => (stale ? route.fulfill({ body: old, contentType: 'application/json' }) : route.fallback()));
  await askInWords(mira, first, 'May I delete the cache?');
  await page.waitForTimeout(600); // The event of the question came, and the page still has the old list.
  assert.equal(await cards(page).count(), 0);
  stale = false;
  await tapAlert(page, request(first));
  await cards(page).getByText('May I delete the cache?').waitFor();
  assert.match(page.url(), /#\/you$/);
});

test('an alert closes the search that is open above its thread', async (t) => {
  const { page, first } = await ready(t, 'iPad Pro 11', '/#/c/infra');
  for (const alert of [request, post]) {
    await page.locator('#side-search').tap();
    await page.locator('dialog.switch-dialog').waitFor();
    await tapAlert(page, alert(first));
    await page.locator('#pane').getByText('I look at the cache.').waitFor();
    assert.equal(await page.locator('dialog, .overlay').count(), 0);
    await page.goBack();
  }
});

for (const wait of [0, 150]) {
  test(`an alert ${wait} ms after the start of an update opens its thread in the new page`, async (t) => {
    const { page, first } = await ready(t);
    const [asked, tapped] = [Promise.withResolvers(), Promise.withResolvers()];
    await page.route(isApp, async (route) => { asked.resolve(); await tapped.promise; await goOn(route); });
    await page.evaluate(() => { setTimeout(() => globalThis.postboxChannels.version.reloadNow(), 0); });
    await asked.promise;
    await page.waitForTimeout(wait);
    await tapAlert(page, request(first));
    tapped.resolve();
    await page.locator('#pane').getByText('I look at the cache.').waitFor();
    assert.match(page.url(), new RegExp(first));
  });
}

test('an alert after the end of the session opens its thread after the sign-in', async (t) => {
  const { page, first } = await ready(t);
  let ended = true;
  await page.route('**/api/**', (route) => (ended ? route.fulfill({ status: 401, json: {} }) : route.fallback()));
  const again = page.waitForRequest((sent) => sent.isNavigationRequest());
  await tapAlert(page, request(first));
  await again;
  await page.getByText('You are signed out').waitFor(); // The hub of this test knows the cookie, so it sends the app again.
  assert.match(page.url(), new RegExp('#/thread/' + first), 'the address keeps the thread');
  ended = false;
  await page.reload();
  await page.locator('#pane').getByText('I look at the cache.').waitFor();
});

test('a question in words goes away with my reply, and news of the agent does not bring it back', async (t) => {
  const { page, mira, first } = await ready(t);
  await askInWords(mira, first, 'May I delete the cache?');
  await cards(page).getByText('May I delete the cache?').waitFor();
  await cards(page).locator('textarea').fill('Yes');
  await cards(page).locator('.composer-send').tap();
  await assertSoon(async () => (await cards(page).count()) === 0, 'the card goes');
  for (const [text, kind] of [['1/3 Delete the cache', 'progress'], ['Thanks. The cache is gone.', 'message']]) {
    await mira.say(first, text, kind);
    await page.waitForFunction((text) => globalThis.postboxChannels.ctx.threads[0].message_count >= text, kind === 'progress' ? 4 : 5);
    await page.waitForTimeout(300);
    assert.equal(await cards(page).count(), 0, kind);
    assert.equal(await page.locator('.tab-bar .count').count(), 0, kind);
  }
  await askInWords(mira, first, 'May I delete the old logs too?');
  await cards(page).getByText('May I delete the old logs too?').waitFor();
});

test('the next question in words shows at once, also when no list came between the two', async (t) => {
  const { h, page, mira, first } = await ready(t);
  await askInWords(mira, first, 'May I delete the cache?');
  await cards(page).getByText('May I delete the cache?').waitFor();
  const lists = Promise.withResolvers();
  await cards(page).locator('textarea').fill('Yes');
  await page.route('**/api/threads', async (route) => { await lists.promise; await goOn(route); });
  await cards(page).locator('.composer-send').tap();
  await assertSoon(async () => !(await h.person('GET', '/api/threads'))[0].record.approval.pending, 'the hub has the answer');
  await askInWords(mira, first, 'May I delete the logs too?');
  lists.resolve();
  await cards(page).getByText('May I delete the logs too?').waitFor({ timeout: 6000 });
});

test('the box of a question goes away with its question, and its text goes to the thread', async (t) => {
  const { h, page, mira, first } = await ready(t);
  await askInWords(mira, first, 'May I clean the disk?');
  await cards(page).getByText('May I clean the disk?').waitFor();
  await cards(page).locator('textarea').fill('No, keep all');
  await h.person('POST', `/api/threads/${first}/messages`, { kind: 'comment', body: 'Yes, clean it' }); // From another device.
  await assertSoon(async () => (await cards(page).count()) === 0, 'the card goes');
  await page.locator('.notice-text').getByText('Your unsent text is in its thread.').waitFor();
  assert.deepEqual(await texts(page), ['No, keep all']);
  await askInWords(mira, first, 'Shall I delete the backups?');
  await cards(page).getByText('Shall I delete the backups?').waitFor();
  assert.equal(await cards(page).locator('textarea').inputValue(), '');
  await tapAlert(page, post(first));
  await page.locator('#pane').getByText('I look at the cache.').waitFor();
  assert.equal(await page.locator('#pane-dock textarea').inputValue(), 'No, keep all');
});

test('my answer is not lost when another device answers while mine does not reach the hub', async (t) => {
  const { h, page, mira, first } = await ready(t);
  await askInWords(mira, first, 'Left or right?');
  await cards(page).getByText('Left or right?').waitFor();
  const [away, sent] = [Promise.withResolvers(), Promise.withResolvers()];
  await page.route('**/api/threads/*/messages', async (route) => { sent.resolve(); await away.promise; return route.abort('connectionfailed'); });
  await cards(page).locator('textarea').fill('Left, and here is why');
  await cards(page).locator('.composer-send').tap();
  await sent.promise;
  await h.person('POST', `/api/threads/${first}/messages`, { kind: 'comment', body: 'Right' });
  await page.waitForFunction(() => !globalThis.postboxChannels.ctx.threads[0].record.approval.pending);
  away.resolve();
  await page.locator('.notice-text').getByText('Your unsent text is in its thread.').waitFor();
  assert.deepEqual(await texts(page), ['Left, and here is why']);
  await page.locator('.notice-action').tap();
  await assertSoon(async () => (await page.locator('#pane-dock textarea').inputValue()) === 'Left, and here is why', 'the notice opens the box');
  assert.deepEqual(await mine(h, first), ['Right']);
});

const texts = (page) => page.evaluate(() => [...globalThis.postboxChannels.ctx.ui.drafts.values()].map((draft) => draft.text).filter(Boolean));

/** The hub gets a post, and the page gets no answer to it nor to the question whether it came. */
async function loseAnswers(page) {
  let down = false;
  await page.route(/\/api\/threads\/[^/]+\/(messages|timeline)/, async (route) => {
    if (!down) return goOn(route);
    if (route.request().method() === 'POST') await route.fetch();
    return route.abort('connectionfailed');
  });
  return (state) => { down = state; };
}
const mine = async (h, id) => (await h.person('GET', `/api/threads/${id}/timeline`)).messages.filter(({ via }) => via === 'human').map(({ body }) => body);

test('the same word answers the next question too, when the first answer had no reply', async (t) => {
  const { h, page, mira, first } = await ready(t);
  const lose = await loseAnswers(page);
  await askInWords(mira, first, 'May I delete the cache?');
  await cards(page).getByText('May I delete the cache?').waitFor();
  await cards(page).locator('textarea').fill('Yes');
  lose(true);
  await cards(page).locator('.composer-send').tap();
  await assertSoon(async () => (await mine(h, first)).length === 1, 'the hub has the first answer');
  await page.locator('.notice-bar.is-error').waitFor();
  lose(false);
  await askInWords(mira, first, 'May I delete ALL the backups?');
  await cards(page).getByText('May I delete ALL the backups?').waitFor();
  // The text of the agent can come before its question. The card of the last question shows it until then.
  await assertSoon(async () => (await cards(page).locator('textarea').inputValue()) === '', 'the next question has an empty box');
  await page.waitForTimeout(1100); // Not a double tap.
  await cards(page).locator('textarea').fill('Yes');
  await cards(page).locator('.composer-send').tap();
  await assertSoon(async () => (await mine(h, first)).length === 2, 'the hub has the second answer');
});

for (const [name, empties] of [['the box of a thread empties itself when its text is in the thread', false], ['a box that I emptied while its text was on the way forgets that text', true]]) test(name, async (t) => {
  const { h, page, mira, first } = await ready(t);
  const lose = await loseAnswers(page);
  await tapAlert(page, post(first));
  await page.locator('#pane').getByText('I look at the cache.').waitFor();
  const [box, send] = [page.locator('#pane-dock textarea'), page.locator('#pane-dock .composer-send')];
  await box.fill('Yes');
  lose(true);
  await send.tap();
  if (empties) await box.fill('');
  await page.locator('.notice-bar.is-error').waitFor();
  lose(false);
  await assertSoon(async () => (await box.inputValue()) === '', 'the text is not here and in the thread');
  await mira.say(first, 'Done. Shall I also delete the backups?');
  await page.locator('#pane').getByText('Shall I also delete the backups?').waitFor();
  await box.fill('Yes');
  await send.tap();
  await assertSoon(async () => (await mine(h, first)).length === 2, 'the second text is another post');
});

test('news of another agent does not take the place of the question on its card', async (t) => {
  const { h, page, mira, first } = await ready(t);
  await askInWords(mira, first, 'May I delete ALL the backups?');
  const jon = await h.agent('jon');
  await jon.say(first, 'FYI: the build is green again.');
  const card = cards(page).first();
  await card.locator('.reply-preview').getByText('the build is green').waitFor();
  assert.equal(await card.locator('.post-name').textContent(), 'mira');
  assert.equal(await card.locator('.goes-to strong').textContent(), 'mira', 'the answer goes to the agent that asks');
  // The first text of this thread can be from the second of the question, and then the card has it too.
  const texts = async () => (await card.locator('.post-body').allTextContents()).filter((text) => text !== 'I look at the cache.');
  assert.deepEqual(await texts(), ['May I delete ALL the backups?']);
  await mira.say(first, 'They use 40 GB.');
  await card.locator('.post-body').getByText('They use 40 GB.').waitFor();
  assert.deepEqual(await texts(), ['May I delete ALL the backups?', 'They use 40 GB.']);
});

test('a text in the second of the question does not take the place of the question', async (t) => {
  const { h, page, mira, first } = await ready(t);
  const command = (action) => mira.run('POST', `/api/threads/${first}/command`, { action });
  // The clock of the hub has seconds. The question gets the one after its text, and the last text comes in the same second.
  const nextSecond = () => new Promise((resolve) => setTimeout(resolve, 1020 - (Date.now() % 1000)));
  await command('claim');
  await nextSecond();
  await mira.say(first, 'May I delete ALL the backups?');
  await nextSecond();
  await command('ask_human');
  await mira.say(first, 'They use 40 GB.');
  const [{ question }, { messages }] = [await h.person('GET', '/api/threads/' + first), await h.person('GET', `/api/threads/${first}/timeline`)];
  const [before, after] = messages.slice(-2).map((message) => question.asked_at - message.created_at);
  assert.ok(before > 0, 'the text is older than its question');
  if (after !== 0) t.diagnostic('The machine is slow: the last text came in a later second. channel-model.test.mjs has each order.');
  const card = cards(page).first();
  await card.locator('.post-body').getByText('They use 40 GB.').waitFor();
  assert.deepEqual(await card.locator('.post-body').allTextContents(), ['May I delete ALL the backups?', 'They use 40 GB.']);
});

test('a link asks again after one refusal that the session survives', async (t) => {
  const { page, first } = await ready(t, 'iPhone 15', '/#/settings');
  await page.waitForTimeout(800); // The lists of the start are here. A refusal of one of them opens the sign-in.
  let refused = false;
  await page.route('**/api/threads', (route) => { if (refused) return goOn(route); refused = true; return route.fulfill({ status: 401, json: {} }); });
  await page.evaluate(() => { globalThis.samePage = true; });
  await tapAlert(page, request(first));
  await page.locator('#pane').getByText('I look at the cache.').waitFor();
  assert.deepEqual([refused, await page.evaluate(() => globalThis.samePage)], [true, true]);
});

test('a link that the hub refuses each time says so, and it does not ask for ever', async (t) => {
  const { page } = await ready(t, 'iPhone 15', '/#/settings');
  await page.waitForTimeout(800); // The lists of the start are here.
  let asked = 0;
  await page.route('**/api/threads/0000*', (route) => { asked += 1; return route.fulfill({ status: 401, json: {} }); });
  await tapAlert(page, request('00000000-0000-7000-8000-00000000000a'));
  await page.locator('.notice-text').getByText('The link did not open.').waitFor();
  assert.equal(asked, 2);
  assert.match(page.url(), /#\/you$/);
});

test('a thread that I left while the hub was away is not gone when I come back', async (t) => {
  const { page, mira } = await ready(t);
  let away = true;
  await page.route(/\/api\/(threads|channels)/, (route) => (away ? route.fulfill({ status: 503, body: '' }) : goOn(route)));
  const id = await mira.post('Disk is full', 'Look at the disk.', 'infra');
  const pane = page.locator('#pane-list');
  await tapAlert(page, post(id));
  await pane.getByText('Loading').waitFor();
  await page.locator('#pane-head [aria-label=Back]').tap();
  await page.waitForTimeout(2500); // The search for the thread ends.
  await tapAlert(page, post(id));
  await page.waitForTimeout(400);
  assert.equal(await pane.textContent(), 'Loading');
  away = false;
  await pane.getByText('Look at the disk.').waitFor();
});

test('news in the thread of a question moves no card', async (t) => {
  const { page, mira, first } = await ready(t);
  await askInWords(mira, first, 'May I delete the cache?');
  await page.waitForTimeout(1100); // The hub compares seconds.
  const second = await mira.post('Old logs', 'I look at the logs.', 'infra');
  await askInWords(mira, second, 'May I delete the logs?');
  const order = () => page.locator('.flow-list > .ask .ask-title').allTextContents();
  await assertSoon(async () => (await cards(page).count()) === 2, 'both questions');
  const before = await order();
  await page.waitForTimeout(1100);
  await mira.say(first, '2/5 Look at the disk', 'progress');
  await mira.say(first, 'The disk is fine.');
  await cards(page).getByText('The disk is fine.').waitFor();
  assert.deepEqual(await order(), before);
});

test('two cards that I filled first go out one after the other, but not with one double tap', async (t) => {
  const { h, page, mira } = await ready(t);
  const asks = [];
  for (const title of ['One', 'Two', 'Three']) asks.push(await mira.ask(title, 'infra'));
  await assertSoon(async () => (await cards(page).locator('.choice-item').count()) === 6, 'three questions');
  for (const at of [0, 1, 2]) await cards(page).nth(at).getByText('Yes', { exact: true }).tap();
  const submit = () => cards(page).first().locator('.form-actions [type=submit]');
  await submit().scrollIntoViewIfNeeded(); // The third tap can move the list.
  const { x, y, width, height } = await submit().boundingBox();
  const tap = () => page.touchscreen.tap(x + width / 2, y + height / 2);
  const answered = async () => (await Promise.all(asks.map(({ artifact }) => h.person('GET', `/api/artifacts/${artifact}/answers`)))).filter(({ answers }) => answers.length).length;
  await tap();
  await page.waitForTimeout(150);
  await tap();
  await assertSoon(async () => (await answered()) === 1, 'the first answer');
  await page.waitForTimeout(700);
  assert.equal(await answered(), 1, 'a double tap sends one answer');
  assert.deepEqual(await cards(page).locator('.choice-item:has(input:checked)').allTextContents().then((all) => all.map((text) => text.trim())), ['Yes', 'Yes'], 'the second tap changes no choice of the next card');
  await submit().tap();
  await assertSoon(async () => (await answered()) === 2, 'the second answer');
  await page.waitForTimeout(100);
});
