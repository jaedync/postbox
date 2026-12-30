// cargo build --bin postbox && node --test web/test/channels_live.mjs
// A real hub, two agents and a person in WebKit with touch. The person answers a form in its channel, writes in a
// thread, and a post goes to all agents of its channel or to the named one. POSTBOX_WEB_DIR tests the scripts of a folder on that hub.
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { createServer } from 'node:net';
import { join, resolve } from 'node:path';
import { after, before, test } from 'node:test';
import { webFromDisk } from './web_dir.mjs';

const target = resolve(process.env.CARGO_TARGET_DIR || join(import.meta.dirname, '../../target'));
const binary = resolve(process.env.POSTBOX_BIN || join(target, 'debug/postbox'));
let pw;
let browser;

before(async () => {
  assert.ok(existsSync(binary), 'Build postbox or set POSTBOX_BIN before running this test');
  mkdirSync(target, { recursive: true });
  pw = await import(process.env.PLAYWRIGHT_MODULE || 'playwright-core');
  pw = pw.default || pw;
  browser = await pw.webkit.launch({ executablePath: process.env.WEBKIT_LAUNCHER });
});
after(() => browser?.close());

async function hub(t) {
  const dir = mkdtempSync(join(target, 'channels-live-'));
  const password = randomBytes(24).toString('hex');
  const env = { HOME: dir, POSTBOX_ADMIN_PASSWORD: password };
  let child;
  t.after(async () => {
    if (child?.pid && child.exitCode === null && child.signalCode === null) {
      const exited = once(child, 'exit');
      child.kill();
      await exited;
    }
    rmSync(dir, { recursive: true, force: true });
  });
  const boot = spawnSync(binary, ['--data-dir', dir, 'token', 'bootstrap', '--principal', 'owner', '--label', 'live'], { env, encoding: 'utf8' });
  assert.equal(boot.status, 0, 'Failed to bootstrap the isolated hub');
  const human = JSON.parse(boot.stdout).token;
  const socket = createServer().listen(0, '127.0.0.1');
  await once(socket, 'listening');
  const addr = '127.0.0.1:' + socket.address().port;
  await new Promise((done, fail) => socket.close((error) => (error ? fail(error) : done())));
  const origin = 'http://' + addr;
  child = spawn(binary, ['serve', '--mode', 'hub', '--addr', addr, '--data-dir', dir], { env, stdio: ['ignore', 'pipe', 'ignore'] });
  await once(child.stdout, 'data', { signal: AbortSignal.timeout(20_000) });

  async function call(method, path, body, token, peer) {
    const answer = await fetch(origin + path, {
      method, redirect: 'error', signal: AbortSignal.timeout(10_000), body: body && JSON.stringify(body),
      headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json', ...(peer ? { 'X-Postbox-Peer': peer, 'X-Postbox-Name': peer.split('@')[0] } : {}) },
    });
    assert.ok(answer.ok, `${method} ${path} returned ${answer.status} ${answer.ok ? '' : await answer.text()}`);
    return answer.status === 204 ? null : answer.json();
  }
  const { token } = await call('POST', '/api/tokens', { scope: 'agent', label: 'agents' }, human);
  async function agent(name) {
    const peer = name + '@box';
    const run = (method, path, body) => call(method, path, body, token, peer);
    await run('POST', '/api/peers/register', { peer, display_name: name, forum_listening: true, forum_receipts: true, agent_wakes: true });
    return {
      peer, run,
      work: (note, done, total, channel) => run('PUT', '/api/me/work', { state: 'working', note, channel, done, total }),
      say: (id, body, kind = 'message') => run('POST', `/api/threads/${id}/messages`, { kind, body }),
      async post(title, body, channel) {
        const made = await run('POST', '/api/threads', { title, slug: title.toLowerCase().replace(/[^a-z0-9]+/g, '-') });
        await run('PUT', `/api/threads/${made.id}/channel`, { channel });
        await run('POST', `/api/threads/${made.id}/messages`, { kind: 'message', body });
        return made.id;
      },
      async ask(title, channel, fields = [{ id: 'go', type: 'choice', label: 'Go ahead?', required: true, options: ['Yes', 'No'] }], thread = null) {
        const made = await run('POST', '/api/artifacts', { title, kind: 'form', ...(thread ? { thread_id: thread } : { create_thread: true, initial_phase: 'inbox' }), payload: { fields } });
        const id = made.thread_id ?? made.artifact?.thread_id;
        await run('PUT', `/api/threads/${id}/channel`, { channel });
        return { id, artifact: made.id ?? made.artifact?.id };
      },
    };
  }
  return { origin, password, agent, person: (method, path, body) => call(method, path, body, human) };
}

async function assertSoon(check, message) {
  const end = Date.now() + 8000;
  while (Date.now() < end) {
    if (await check()) return;
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
  assert.fail(message);
}

async function open(t, h, profile, path = '/channels') {
  const context = await browser.newContext({ ...pw.devices[profile], serviceWorkers: 'block' });
  t.after(() => context.close());
  await webFromDisk(context);
  assert.equal((await context.request.post(h.origin + '/api/auth/login', { data: { password: h.password } })).status(), 200);
  const page = await context.newPage();
  page.setDefaultTimeout(12_000);
  const faults = [];
  // WebKit reports the second one for each request that a change of page stops. All requests go to the origin of the page.
  // The third one is a script of Playwright 1.63 (`serviceWorkers: 'block'`) in the sandboxed frame of a file.
  const noise = ['interactive-widget', 'due to access control checks', 'Service Worker is disabled because the context is sandboxed'];
  const fault = (text) => { if (!noise.some((part) => text.includes(part))) faults.push(text); };
  page.on('pageerror', (error) => fault(String(error)));
  page.on('console', (message) => { if (message.type() === 'error') fault(message.text()); });
  await page.goto(h.origin + path);
  return { page, faults };
}

for (const profile of ['iPhone 15', 'iPad Pro 11']) {
  test(profile + ': a person and two agents talk in a channel', async (t) => {
    const h = await hub(t);
    const builder = await h.agent('builder');
    const checker = await h.agent('checker');
    const { page, faults } = await open(t, h, profile);
    const phone = profile === 'iPhone 15';
    const go = (name) => (phone ? page.locator('.tab-bar') : page.locator('.side')).getByRole('link', { name }).first().tap();

    if (phone) await go('Channels');
    await page.getByRole('button', { name: 'New channel' }).filter({ visible: true }).tap();
    await page.getByLabel('Name', { exact: true }).fill('infra');
    await page.getByRole('button', { name: 'Create channel' }).tap();
    await page.getByRole('heading', { name: '#infra' }).first().waitFor();

    // A form comes in and shows itself. The person answers it in its place.
    const asked = await builder.ask('Restart the backup job', 'infra');
    const post = page.locator(`.post[data-thread="${asked.id}"]`);
    await post.getByText('Yes', { exact: true }).tap();
    await post.getByRole('button', { name: 'Submit' }).tap();
    await post.getByText('You answered').waitFor();
    const { answers } = await builder.run('GET', `/api/artifacts/${asked.artifact}/answers`);
    assert.deepEqual([answers.at(-1).via, answers.at(-1).answers.go], ['human', 'Yes']);

    // The agent works in the thread. Its steps show in the channel, in one line.
    await builder.say(asked.id, '1/3 Stop the old job', 'progress');
    await builder.say(asked.id, '2/3 Start the new job', 'progress');
    await post.getByText('Start the new job').waitFor();
    assert.equal(await post.locator('.live').count(), 1);
    await builder.say(asked.id, 'The backup job runs again.');
    await post.locator('.reply-bar').tap();

    // The person names one agent, and only that agent gets the post.
    const box = page.locator('.pane .composer-input');
    await box.fill('Good. @checker please look at the first copy.');
    await page.locator('.pane .goes-to').getByText('checker').waitFor();
    await page.locator('.pane').getByRole('button', { name: 'Send' }).tap();
    await page.locator('.pane').getByText('Sent to checker').waitFor();
    const notices = await h.person('GET', `/api/threads/${asked.id}/notifications`);
    assert.deepEqual((notices.notifications ?? notices).map((notice) => notice.notify_peer), [checker.peer]);
    await checker.say(asked.id, 'The first copy is complete.');
    await page.locator('.pane').getByText('The first copy is complete.').waitFor();
    assert.equal(await page.locator('.pane .live').count(), 0, 'a post ends the progress line');

    // A new post in the channel goes to all its agents, and it becomes a thread. Each agent has its own receipt.
    await checker.work('Check the copies', 1, 3, 'infra');
    await page.locator('.pane').getByRole('button', { name: phone ? 'Back' : 'Close', exact: true }).filter({ visible: true }).tap();
    const goesTo = page.locator('#dock .goes-to');
    await goesTo.getByText('builder, checker').waitFor();
    await goesTo.tap();
    assert.deepEqual((await page.getByRole('menuitemradio').or(page.getByRole('menuitem')).allInnerTexts()).map((text) => text.split('\n')[0]), ['All 2 agents', 'builder', 'checker', 'Nobody']);
    await page.keyboard.press('Escape');
    await page.locator('.dock .composer-input').first().fill('What is next?');
    await page.locator('#dock').getByRole('button', { name: 'Send' }).tap();
    await page.locator('.post').getByText('Sent to 2 agents').waitFor();
    const all = await h.person('GET', '/api/threads');
    const mine = (all.threads ?? all).find((thread) => thread.title.includes('What is next'));
    const sent = await h.person('GET', `/api/threads/${mine.id}/notifications`);
    const [first] = (sent.notifications ?? sent).filter((notice) => notice.notify_peer === checker.peer);
    assert.deepEqual((sent.notifications ?? sent).map((notice) => notice.notify_peer).sort(), [builder.peer, checker.peer]);
    await checker.run('POST', `/api/threads/${mine.id}/notifications/pickup`, { delivery_ids: [first.delivery_id], batch_id: crypto.randomUUID() });
    await page.locator('.post').getByText('1 of 2 agents has it').waitFor();
    const { placements } = await h.person('GET', '/api/channels');
    assert.equal(placements[mine.id], 'infra');

    // A question waits for the person below a newer report too, and also when no agent asked for the Inbox.
    const held = await checker.post('Copy report', 'I read the copies.', 'infra');
    const later = await checker.ask('Delete the old copy', 'infra', undefined, held);
    await checker.run('POST', '/api/artifacts', { title: 'Copies', kind: 'markdown', thread_id: held, body: '# Copies' });
    await page.locator(`.post[data-thread="${held}"]`).getByText('Waits for you').waitFor();
    await page.locator(`.post[data-thread="${held}"]`).getByText('No', { exact: true }).tap();
    await page.locator(`.post[data-thread="${held}"]`).getByRole('button', { name: 'Submit' }).tap();
    await assertSoon(async () => (await checker.run('GET', `/api/artifacts/${later.artifact}/answers`)).answers.at(-1)?.answers.go === 'No', 'the answer went to the question');

    // Done and Remind are the states of the thread engine.
    await post.getByRole('button', { name: 'More' }).tap();
    await page.getByRole('menuitem', { name: /Mark as done/ }).tap();
    await post.getByText('Done', { exact: true }).waitFor();
    assert.equal((await h.person('GET', '/api/threads/' + asked.id)).record.state.phase, 'settled');

    const wide = await page.evaluate(() => document.documentElement.scrollWidth - innerWidth);
    assert.equal(wide, 0, 'the page is as wide as the screen');
    assert.deepEqual(faults, []);
  });
}

test('iPhone 15: the person sees which agent woke which one', async (t) => {
  const h = await hub(t);
  const [builder, checker] = [await h.agent('builder'), await h.agent('checker')];
  await h.person('POST', '/api/channels', { name: 'infra' });
  const thread = await builder.post('Backup job', 'I moved the backup job.', 'infra');
  const { page, faults } = await open(t, h, 'iPhone 15', '/channels#/c/infra/t/' + thread);
  const pane = page.locator('.pane');
  await pane.getByText('I moved the backup job.').waitFor();
  const path = '/api/threads/' + thread;
  const sent = await builder.run('POST', path + '/messages', { kind: 'message', body: '@checker can you read the first copy?', wake: ['checker'] });
  await pane.getByText('Sent to checker').waitFor();
  await checker.run('POST', path + '/notifications/pickup', { delivery_ids: [sent.notified[0].delivery_id], batch_id: crypto.randomUUID() });
  await pane.getByText('checker has it').waitFor();
  assert.deepEqual(faults, []);
});

test('iPhone 15: new content takes no focus, no place and no mark from the reader', async (t) => {
  const h = await hub(t);
  const builder = await h.agent('builder');
  await h.person('POST', '/api/channels', { name: 'infra', purpose: '' });
  const first = await builder.ask('Name the job', 'infra', [{ id: 'name', type: 'text', label: 'What is its name?', required: true }]);
  const names = ['Alpha', 'Bravo', 'Charlie', 'Delta', 'Echo', 'Foxtrot', 'Golf', 'Hotel'];
  for (const name of names) await builder.post('Report ' + name, 'Line of a report.\n\n'.repeat(4), 'infra');
  const { page, faults } = await open(t, h, 'iPhone 15');
  await page.goto(h.origin + '/channels#/c/infra');
  await page.getByText('Report Hotel').waitFor();

  // A question out of view has a way to it, and the way goes when the question is in view.
  const way = page.getByRole('button', { name: '1 question waits for you' });
  await assertSoon(async () => {
    await page.locator('#flow').evaluate((node) => { node.scrollTop = node.scrollHeight; }); // The page can still open its first screen.
    return way.isVisible();
  }, 'the way to the question');
  await way.tap();
  const post = page.locator(`.post[data-thread="${first.id}"]`);
  const field = post.getByRole('textbox').first();
  await field.tap();
  await way.waitFor({ state: 'hidden' });
  await field.fill('nightly');

  // A step of the work draws the post again. The form keeps the caret, and the box and the tabs stay out of the way.
  await builder.say(first.id, '1/2 Read the list', 'progress');
  await post.getByText('Read the list').waitFor();
  assert.equal(await field.evaluate((node) => document.activeElement === node && node.value), 'nightly');
  assert.equal(await page.locator('#dock').isVisible(), false);
  await post.getByRole('button', { name: 'Submit' }).tap();
  await post.getByText('You answered: ').waitFor();
  await post.getByText('Sent to builder').waitFor();

  // Replies below the edge of the pane stay new until the reader comes to them.
  const long = await builder.post('Long thread', 'Start', 'infra');
  await h.person('POST', `/api/threads/${long}/messages`, { kind: 'comment', body: 'Tell me all.' });
  await builder.say(long, 'A long answer.\n\n'.repeat(60));
  await page.goto(h.origin + `/channels#/c/infra/t/${long}`);
  await page.locator('.pane').getByText('Show more').waitFor();
  await page.locator('.pane').getByText('Show more').tap();
  const body = page.locator('.pane-body');
  const atEnd = () => body.evaluate((node) => node.scrollHeight - node.scrollTop - node.clientHeight < 5);
  await page.waitForTimeout(400);
  await body.evaluate((node) => { node.scrollTop = node.scrollHeight; });
  await builder.work('Read the list', 1, 2, 'infra');
  await page.waitForTimeout(900);
  assert.equal(await atEnd(), true, 'the news of an agent moves no reader from the end of a long reply');
  await body.evaluate((node) => { node.scrollTop = 0; });
  await page.waitForTimeout(1500);
  await builder.say(long, 'One more thing.');
  await page.waitForTimeout(1500);
  const list = async () => { const all = await h.person('GET', '/api/threads'); return (all.threads ?? all).find((thread) => thread.id === long).unread_for_human; };
  assert.equal(await list(), true);
  await page.locator('.pane-body').evaluate((node) => { node.scrollTop = node.scrollHeight; });
  await assertSoon(async () => (await list()) === false, 'the end of the thread is in view');

  // The words of the reader come into view, also when the reader was far up.
  await page.locator('.pane-body').evaluate((node) => { node.scrollTop = 0; });
  await page.locator('.pane .composer-input').fill('That is all, thanks.');
  await page.locator('.pane .composer-send').tap();
  await assertSoon(() => page.locator('.pane-body').evaluate((node) => node.textContent.includes('That is all, thanks.') && node.scrollHeight - node.scrollTop - node.clientHeight < 5), 'the pane goes to the new reply');

  // A post that the hub refuses stays in its box, and the second try makes no second thread.
  await page.goto(h.origin + '/channels#/c/infra');
  let refuse = true;
  await page.route('**/api/threads/*/messages', (route) => {
    if (!refuse || route.request().method() !== 'POST') return route.continue();
    refuse = false;
    return route.fulfill({ status: 409, contentType: 'application/json', body: '{"error":"peer_not_listening"}' });
  });
  const box = page.locator('#dock .composer-input');
  await box.fill('@builder');
  assert.equal(await page.locator('#dock').getByRole('button', { name: 'Send' }).isDisabled(), true, 'a name alone is not a post');
  await box.fill('Run it at four');
  await page.locator('#dock .goes-to').getByText('builder').waitFor();
  await page.locator('#dock').getByRole('button', { name: 'Send' }).tap();
  await page.getByText('stopped listening').waitFor();
  assert.equal(await box.inputValue(), 'Run it at four');
  await page.waitForTimeout(400);
  assert.equal(await page.locator('.post').getByText('Run it at four').count(), 0);
  await page.locator('#dock').getByRole('button', { name: 'Send' }).tap();
  await page.locator('.post').getByText('Run it at four').waitFor();
  const threads = await h.person('GET', '/api/threads');
  assert.equal((threads.threads ?? threads).filter((thread) => thread.title === 'Run it at four').length, 1);

  // A form that is taller than the screen comes in at its first line.
  const options = ['One', 'Two', 'Three', 'Four'];
  const tall = await builder.ask('A tall question', 'infra', ['a', 'b'].map((id) => ({ id, type: 'choice', label: 'Which one for ' + id + '?', required: true, options })));
  const start = page.locator(`.post[data-thread="${tall.id}"] .post-title`);
  await page.getByText('Which one for b?').waitFor();
  await assertSoon(async () => { const box = await start.boundingBox(); return box && box.y > 40 && box.y < 300; }, 'the title of the form is in view');
  assert.deepEqual(faults.filter((fault) => !fault.includes('409')), []);
});

test('iPad Pro 11: an address of an older file shows that file, and Back goes to the screen before', async (t) => {
  const h = await hub(t);
  const builder = await h.agent('builder');
  await h.person('POST', '/api/channels', { name: 'infra', purpose: '' });
  const first = await builder.ask('First question', 'infra');
  const second = await builder.ask('Second question', 'infra', undefined, first.id);
  assert.equal(second.id, first.id);
  const { page, faults } = await open(t, h, 'iPad Pro 11');
  const files = Promise.withResolvers();
  await page.route('**/api/artifacts?*', async (route) => { await files.promise; await route.continue(); });
  await page.goto(h.origin + `/channels#/c/infra/t/${first.id}/file/${first.artifact}`);
  const pane = page.locator('.pane');
  await pane.getByText('Loading').waitFor();
  assert.equal(await pane.getByText('Second question').count(), 0);
  files.resolve();
  await pane.getByRole('heading', { name: 'First question' }).waitFor();
  assert.equal(await pane.getByText('Second question').count(), 0);
  await pane.getByRole('button', { name: 'Full screen' }).tap();
  await page.locator('.main').waitFor({ state: 'hidden' });
  await pane.getByRole('button', { name: 'Leave full screen' }).tap();
  await page.locator('.main').waitFor();
  await pane.getByRole('button', { name: 'Close' }).tap();
  await pane.waitFor({ state: 'hidden' });
  assert.deepEqual(faults, []);
});

test('iPhone 15: with a slow hub, my reply comes into view, and a late one moves and marks no other thread', async (t) => {
  const h = await hub(t);
  const builder = await h.agent('builder');
  await h.person('POST', '/api/channels', { name: 'infra', purpose: '' });
  const thread = async (title) => {
    const id = await builder.post(title, 'Start', 'infra');
    await h.person('POST', `/api/threads/${id}/messages`, { kind: 'comment', body: 'Tell me all.' });
    await builder.say(id, 'A long answer.\n\n'.repeat(60));
    return id;
  };
  const here = await thread('Here');
  const other = await thread('Other');
  const { page, faults } = await open(t, h, 'iPhone 15');
  let hold = 0;
  await page.route('**/api/**', async (route) => {
    const post = route.request().method() === 'POST' && route.request().url().endsWith('/messages');
    await new Promise((resolve) => setTimeout(resolve, post ? hold || 150 : 150));
    await route.continue();
  });
  const body = page.locator('.pane-body');
  const show = async (id) => {
    await page.evaluate((hash) => { location.hash = hash; }, `#/c/infra/t/${id}`);
    await page.locator('.pane').getByText('Show more').tap();
    await page.waitForTimeout(500);
  };
  const send = async (words) => { await page.locator('.pane .composer-input').fill(words); await page.locator('.pane .composer-send').tap(); };
  await show(here);
  await body.evaluate((node) => { node.scrollTop = node.scrollHeight; });
  await send('Thank you.');
  await page.locator('.pane').getByText('Thank you.').waitFor();
  await page.waitForTimeout(900);
  assert.ok(await body.evaluate((node) => node.scrollHeight - node.scrollTop - node.clientHeight) < 5, 'my reply is in view');

  hold = 4000;
  await send('One more question.');
  await show(other);
  await body.evaluate((node) => { node.scrollTop = 300; });
  await builder.say(other, 'News in the other thread.');
  await assertSoon(() => body.evaluate((node) => node.textContent.includes('News in the other thread.')), 'the news is in the pane');
  await assertSoon(async () => (await h.person('GET', `/api/threads/${here}/timeline`)).messages.some((message) => message.body === 'One more question.'), 'the late reply is on the hub');
  await page.waitForTimeout(1200);
  assert.ok(Math.abs(await body.evaluate((node) => node.scrollTop) - 300) < 5, 'the other thread stays where the reader left it');
  const all = await h.person('GET', '/api/threads');
  assert.equal((all.threads ?? all).find((entry) => entry.id === other).unread_for_human, true);
  assert.deepEqual(faults, []);
});

test('iPhone 15: a post or a version that did not load stays new', async (t) => {
  const h = await hub(t);
  const builder = await h.agent('builder');
  for (const name of ['infra', 'site']) await h.person('POST', '/api/channels', { name, purpose: '' });
  const report = await builder.run('POST', '/api/artifacts', { title: 'The report', kind: 'markdown', create_thread: true, body: 'First version' });
  const [file, thread] = [report.id ?? report.artifact.id, report.thread_id ?? report.artifact.thread_id];
  await builder.run('PUT', `/api/threads/${thread}/channel`, { channel: 'infra' });
  const start = Math.floor(Date.now() / 1000);
  await assertSoon(() => Math.floor(Date.now() / 1000) > start, 'times are whole seconds, and only a post after the start of its channel is new');
  const words = await builder.post('Read me', 'The words of the post', 'site');
  const { page } = await open(t, h, 'iPhone 15');
  const seen = async () => (await h.person('GET', '/api/channels')).views.find((view) => view.channel === 'site')?.seen_at ?? 0;
  const unread = async () => { const all = await h.person('GET', '/api/threads'); return (all.threads ?? all).find((entry) => entry.id === thread).artifact_unread; };
  let broken = true;
  const fail = (route) => (broken ? route.fulfill({ status: 500, contentType: 'application/json', body: '{"error":"down"}' }) : route.continue());
  await page.goto(h.origin + `/channels#/c/infra/t/${thread}/file`);
  await page.locator('.pane').getByText('First version').waitFor();
  await assertSoon(async () => (await unread()) === false, 'the version in view is read');
  await page.route(`**/api/artifacts/${file}*`, fail);
  await builder.run('POST', '/api/artifacts', { artifact_id: file, title: 'The report', kind: 'markdown', body: 'Second version' });
  await assertSoon(unread, 'the hub has a new version');
  await page.waitForTimeout(1500);
  assert.equal(await unread(), true, 'the pane still shows the first version');
  await page.route(`**/api/threads/${words}/timeline`, fail);
  await page.goto(h.origin + '/channels#/c/site');
  await page.reload();
  await page.getByText('Read me').first().waitFor();
  await page.waitForTimeout(1500);
  assert.equal(await seen(), 0, 'the reader did not see the words');
  broken = false;
  await page.getByText('The words of the post').first().waitFor();
  await assertSoon(async () => (await seen()) > 0, 'the channel is seen after its words are there');
});

test('iPhone 15: a post to an agent that goes offline wakes no other agent, and my correction goes to the ones that got the post', async (t) => {
  const h = await hub(t);
  await h.person('POST', '/api/channels', { name: 'atlas' });
  const [mira, otto] = [await h.agent('mira'), await h.agent('otto'), await h.agent('nils')];
  for (const agent of [mira, otto]) await agent.work('Ready', undefined, undefined, 'atlas');
  const { page, faults } = await open(t, h, 'iPhone 15', '/channels#/c/atlas');
  const target = page.locator('#dock .goes-to');
  const send = page.locator('#dock .composer-send');
  await page.locator('#dock .composer-input').fill('@mira delete the old backups');
  await target.getByText('mira').waitFor();
  await mira.run('POST', '/api/peers/disconnect', { peer: mira.peer });
  await target.getByText('Not listening:').waitFor();
  await send.tap();
  await page.locator('.post').getByText('delete the old backups').waitFor();
  const idOf = async (title) => (await h.person('GET', '/api/threads')).find((entry) => entry.title === title).id;
  const woken = async (title) => {
    return (await h.person('GET', `/api/threads/${await idOf(title)}/notifications`)).map((notice) => notice.notify_peer);
  };
  assert.deepEqual(await woken('@mira delete the old backups'), []);
  await page.locator('#dock .composer-input').fill('Check the disk');
  await target.getByText('otto').waitFor();
  await send.tap();
  await page.locator('.post').getByText('Check the disk').waitFor();
  await page.goto(h.origin + '/channels#/c/atlas/t/' + await idOf('Check the disk'));
  await page.locator('#pane-dock .goes-to').getByText('otto').waitFor();
  await page.locator('#pane-dock .composer-input').fill('Also the second one');
  await page.locator('#pane-dock .composer-send').tap();
  await page.locator('#pane-list').getByText('Also the second one').waitFor();
  assert.deepEqual(await woken('Check the disk'), [otto.peer, otto.peer]);
  assert.deepEqual(faults, []);
});

test('iPhone 15: a post and a reply go out one time when the answer of the hub gets lost', async (t) => {
  const h = await hub(t);
  await h.person('POST', '/api/channels', { name: 'atlas' });
  const { page } = await open(t, h, 'iPhone 15', '/channels#/c/atlas');
  let lose = [];
  await page.route(/\/api\/threads\/[^/]+\/(messages|timeline)$/, async (route) => {
    const fault = lose.shift();
    if (fault === 'answer') await route.fetch(); // The hub has the text, and its answer gets lost.
    return fault ? route.abort('connectionreset') : route.continue();
  });
  const box = page.locator('#dock .composer-input');
  await box.fill('Restart the backup job');
  lose = ['answer', 'request'];
  await page.locator('#dock .composer-send').tap();
  await page.getByText('The hub did not answer.').waitFor();
  assert.equal(await box.inputValue(), 'Restart the backup job');
  await page.locator('#dock .composer-send').tap();
  await assertSoon(async () => (await box.inputValue()) === '', 'the second try finds the post on the hub');
  await page.locator('.post').getByText('Restart the backup job').waitFor();
  const threads = (await h.person('GET', '/api/threads')).filter((thread) => thread.title === 'Restart the backup job');
  assert.deepEqual(threads.map((thread) => thread.message_count), [1]);
  await page.goto(h.origin + '/channels#/c/atlas/t/' + threads[0].id + '/replies');
  await page.reload();
  const reply = page.locator('#pane-dock .composer-input');
  await reply.fill('Now');
  lose = ['answer'];
  await page.locator('#pane-dock .composer-send').tap();
  await assertSoon(async () => (await reply.inputValue()) === '', 'the page asks the thread at once');
  const { messages } = await h.person('GET', `/api/threads/${threads[0].id}/timeline`);
  assert.deepEqual(messages.map((message) => message.body), ['Restart the backup job', 'Now']);
});

test('iPhone 15: text that I did not send stays, in Mail and in the channels, when I go from one to the other', async (t) => {
  const h = await hub(t);
  await h.person('POST', '/api/channels', { name: 'atlas' });
  const mira = await h.agent('mira');
  const { artifact } = await mira.ask('Which index?', 'atlas', [{ id: 'why', type: 'text', label: 'Which one?', required: true }]);
  const { page, faults } = await open(t, h, 'iPhone 15', '/#/artifact/' + artifact);
  const answer = page.locator('textarea').first();
  await answer.fill('An answer that I did not send yet');
  await page.goto(h.origin + '/channels#/c/atlas');
  await page.locator('#dock .composer-input').fill('Half a post');
  await assertSoon(async () => (await page.locator('.form-card textarea').first().inputValue()) === 'An answer that I did not send yet', 'the answer comes along');
  await page.goto(h.origin + '/#/artifact/' + artifact);
  await assertSoon(async () => (await answer.inputValue()) === 'An answer that I did not send yet', 'the answer is back in Mail');
  await page.goto(h.origin + '/channels#/c/atlas');
  await assertSoon(async () => (await page.locator('#dock .composer-input').inputValue()) === 'Half a post', 'the post is back in its box');
  assert.deepEqual(faults, []);

  // A sign-out in Mail leaves no text in the tab.
  await page.goto(h.origin + '/#/settings');
  assert.ok(await page.evaluate(() => sessionStorage.getItem('postbox.channel_boxes.v1')?.includes('Half a post')));
  await page.getByRole('button', { name: 'Sign out' }).tap();
  await assertSoon(() => page.evaluate(() => !Object.keys(sessionStorage).some((key) => /drafts|boxes/.test(key))), 'the texts are gone');
});

test('iPhone 15: a reply that I sent in Mail does not come back as unsent when I leave before the answer', async (t) => {
  const h = await hub(t);
  const mira = await h.agent('mira');
  await h.person('POST', '/api/channels', { name: 'atlas' });
  const thread = await mira.post('Old backups', 'May I delete the old one?', 'atlas');
  const { page, faults } = await open(t, h, 'iPhone 15', '/#/thread/' + thread);
  const box = page.locator('.forum-composer textarea');
  let hold = 'answer';
  await page.route('**/api/threads/*/messages', async (route) => {
    if (route.request().method() !== 'POST') return route.fallback();
    if (hold === 'answer') await route.fetch(); // The hub gets it, and the page never hears of it.
    return undefined;
  });
  const bodies = async () => ((messages) => (messages.messages ?? messages).filter((message) => message.via === 'human').map((message) => message.body))(await h.person('GET', '/api/threads/' + thread + '/messages'));
  const sent = [];
  page.on('request', (request) => { if (request.method() === 'POST' && request.url().endsWith('/messages')) sent.push(request.postDataJSON().body); });
  const leave = async (text) => {
    await box.fill(text);
    await assertSoon(async () => (await page.locator('.forum-composer .forum-recipient').inputValue()) === mira.peer, 'the page knows who listens');
    await page.locator('.forum-composer').getByRole('button', { name: 'Reply' }).tap();
    await assertSoon(() => sent.includes(text), 'the reply left the page');
    if (hold === 'answer') await assertSoon(async () => (await bodies()).includes(text), 'the hub has the reply');
    await page.goto(h.origin + '/channels');
    await page.locator('.tab-bar').waitFor();
    await page.goto(h.origin + '/#/thread/' + thread);
    await box.waitFor();
  };
  await leave('Delete it');
  await page.getByText('Delete it', { exact: true }).first().waitFor();
  await page.waitForTimeout(500);
  assert.equal(await box.inputValue(), '');
  hold = 'request';
  await leave('And the one before');
  await assertSoon(async () => (await box.inputValue()) === 'And the one before', 'a reply that the hub does not have comes back');
  assert.deepEqual(await bodies(), ['Delete it']);
  assert.deepEqual(faults, []);
});

test('iPhone 15: a text that comes back to Mail goes to the agent that listens, also when the list of agents is late', async (t) => {
  const h = await hub(t);
  const mira = await h.agent('mira');
  await h.person('POST', '/api/channels', { name: 'atlas' });
  const thread = await mira.post('Old backups', 'May I delete the old one?', 'atlas');
  const { page, faults } = await open(t, h, 'iPhone 15', '/#/thread/' + thread);
  const box = page.locator('.forum-composer textarea');
  await box.fill('Delete it');
  await page.goto(h.origin + '/channels');
  await page.locator('.tab-bar').waitFor();
  const roster = Promise.withResolvers();
  await page.route('**/api/peers', async (route) => { await roster.promise; await route.continue(); });
  await page.goto(h.origin + '/#/thread/' + thread);
  await assertSoon(async () => (await box.inputValue()) === 'Delete it', 'the text is back');
  roster.resolve();
  const recipient = page.locator('.forum-composer .forum-recipient');
  await assertSoon(async () => (await recipient.inputValue()) === mira.peer, 'the reply goes to the agent that listens');
  await page.locator('.forum-composer').getByRole('button', { name: 'Reply' }).tap();
  await assertSoon(async () => {
    const answer = await h.person('GET', '/api/threads/' + thread + '/messages');
    return (answer.messages ?? answer).some((message) => message.body === 'Delete it');
  }, 'the hub has the reply');

  // A choice of the writer goes to the channels and back with the text.
  await assertSoon(async () => (await box.inputValue()) === '', 'the box is empty again');
  await box.fill('No hurry');
  await recipient.selectOption('post');
  await page.goto(h.origin + '/channels');
  await page.locator('.tab-bar').waitFor();
  await page.goto(h.origin + '/#/thread/' + thread);
  await assertSoon(async () => (await box.inputValue()) === 'No hurry', 'the second text is back');
  await assertSoon(async () => (await recipient.locator('option', { hasText: 'Notify mira' }).count()) === 1, 'the list of agents is there');
  assert.equal(await recipient.inputValue(), 'post');
  assert.deepEqual(faults, []);
});

test('iPhone 15: the box in Mail follows what its thread shows after a lost request or a lost answer', async (t) => {
  const h = await hub(t);
  const mira = await h.agent('mira');
  await h.person('POST', '/api/channels', { name: 'atlas' });
  const thread = await mira.post('Old backups', 'Shall I go on?', 'atlas');
  const { page, faults } = await open(t, h, 'iPhone 15', '/#/thread/' + thread);
  let fault = null; // 'request' stops it before the hub, 'answer' lets the hub take it and stops the answer when the test says so.
  const answer = Promise.withResolvers();
  await page.route('**/api/threads/*/messages', async (route) => {
    if (route.request().method() !== 'POST' || !fault) return route.continue();
    if (fault === 'answer') { await route.fetch(); await answer.promise; }
    return route.abort('connectionreset');
  });
  const box = page.locator('.forum-composer textarea');
  const mine = page.locator('.forum-stream').getByText('Continue', { exact: true });
  const send = async (next) => { fault = next; await box.fill('Continue'); await page.locator('.forum-composer').getByRole('button', { name: 'Reply' }).tap(); };
  await assertSoon(async () => (await page.locator('.forum-composer select').inputValue()) === mira.peer, 'Mail knows who listens');
  await send(null);
  await assertSoon(async () => (await mine.count()) === 1 && (await box.inputValue()) === '', 'the first one went out');

  await send('request');
  await page.locator('#notice-bar.is-error').getByRole('button', { name: 'Dismiss' }).tap();
  await mira.say(thread, 'I wait for you.');
  await page.getByText('I wait for you.').first().waitFor();
  await page.waitForTimeout(1500);
  assert.equal(await box.inputValue(), 'Continue', 'the same words a second time are a new reply');

  // Mail opens again. The box shows before the posts of the thread and before the name of the reader.
  const loaded = Promise.withResolvers();
  const slow = async (route) => { await loaded.promise; await route.continue(); };
  await page.route('**/api/threads/*/timeline', slow);
  await page.route('**/api/me', slow);
  await box.fill('');
  await page.reload();
  await assertSoon(async () => (await page.locator('.forum-composer select').inputValue()) === mira.peer, 'Mail knows who listens');
  assert.equal(await mine.count(), 0, 'the posts are not here yet');
  await send('request');
  loaded.resolve();
  await assertSoon(async () => (await mine.count()) === 1, 'the posts are here');
  await page.waitForTimeout(500);
  assert.equal(await box.inputValue(), 'Continue', 'a post that loads late is not the new reply');
  await page.locator('#notice-bar.is-error').getByRole('button', { name: 'Dismiss' }).tap();

  await send('answer');
  await assertSoon(async () => (await mine.count()) === 2, 'the thread shows it before its request ends');
  assert.equal(await box.inputValue(), 'Continue', 'the request is still open');
  answer.resolve();
  await assertSoon(async () => (await box.inputValue()) === '', 'the box is empty when the request fails');
  await send('request');
  await page.locator('#notice-bar.is-error').waitFor();
  await h.person('POST', `/api/threads/${thread}/messages`, { kind: 'comment', body: 'Continue' });
  await assertSoon(async () => (await box.inputValue()) === '', 'the reply came after all');
  await assertSoon(async () => !(await page.locator('#notice-bar.is-error').isVisible()), 'its error goes with it');
  const { length } = (await h.person('GET', `/api/threads/${thread}/messages`)).filter((message) => message.body === 'Continue');
  assert.equal(length, 3);
  assert.deepEqual(faults.filter((text) => !/network connection|Failed to load resource|Load failed/i.test(text)), []);
});

test('iPhone 15: a thread that I open after a new file counts as read, so that its next post can send a push', async (t) => {
  const h = await hub(t);
  const mira = await h.agent('mira');
  await h.person('POST', '/api/channels', { name: 'atlas' });
  const thread = await mira.post('Old backups', 'The list comes next.', 'atlas');
  await h.person('POST', `/api/threads/${thread}/read`, {});
  const file = await mira.run('POST', '/api/artifacts', { title: 'List', kind: 'markdown', body: 'Two old copies.', thread_id: thread, create_thread: false });
  await assertSoon(() => Date.now() / 1000 >= file.artifact.created_at + 1, 'the hub compares whole seconds');
  const { page, faults } = await open(t, h, 'iPhone 15', '/channels#/you');
  const marks = [];
  page.on('request', (request) => { if (request.method() === 'POST' && request.url().endsWith(`/threads/${thread}/read`)) marks.push(request); });
  await page.goto(h.origin + '/channels#/c/atlas/t/' + thread);
  await assertSoon(() => marks.length === 1, 'the hub hears that I came after the file');
  await mira.run('POST', '/api/peers/heartbeat', { peer: mira.peer });
  await page.waitForTimeout(1500);
  assert.equal(marks.length, 1, 'one time for each file');
  // A thread that `postbox_publish` made has no messages.
  const { artifact } = await mira.run('POST', '/api/artifacts', { title: 'Photos', kind: 'markdown', body: 'Three photos.', create_thread: true });
  await h.person('PUT', `/api/threads/${artifact.thread_id}/channel`, { channel: 'atlas' });
  await page.goto(h.origin + '/channels#/you');
  const opened = page.waitForRequest((request) => request.method() === 'POST' && request.url().endsWith(`/threads/${artifact.thread_id}/read`));
  await page.goto(h.origin + '/channels#/c/atlas/t/' + artifact.thread_id);
  await opened;
  assert.deepEqual(faults, []);
});

test('iPad Pro 11: the thread of a swarm shows its workers and its step, and my reply goes to their session', async (t) => {
  const h = await hub(t);
  await h.person('POST', '/api/channels', { name: 'atlas' });
  const mira = await h.agent('mira');
  const thread = await mira.post('Check the fix', 'Five workers check the new release.', 'atlas');
  const worker = (as, key, body) => mira.run('POST', `/api/threads/${thread}/messages`, { kind: 'message', body, as, key });
  await worker('scout', 'run7:1', 'The old pages load.');
  await worker('critic', 'run7:2', 'One test waits for a fixed time.');
  await worker('critic', 'run7:2', 'One test waits for a fixed time.');
  await mira.say(thread, '5/7 Check the fix', 'progress');
  const { page, faults } = await open(t, h, 'iPad Pro 11', '/channels#/c/atlas/t/' + thread);
  const pane = page.locator('#pane');
  await pane.getByText('One test waits for a fixed time.').waitFor();
  if (process.env.SHOTS) await page.screenshot({ path: process.env.SHOTS + '/swarm.png' });
  assert.equal(await pane.getByText('One test waits for a fixed time.').count(), 1, 'a second try is no second reply');
  for (const name of ['mira/scout', 'mira/critic']) assert.equal(await pane.getByText(name, { exact: true }).count(), 1, name);
  await pane.locator('.composer-input').fill('Fix that test');
  assert.match(await pane.locator('.composer').innerText(), /To\s+mira(?!\/)/);
  await pane.getByRole('button', { name: 'Send' }).tap();
  await assertSoon(async () => (await h.person('GET', `/api/threads/${thread}/notifications`)).some((one) => one.notify_peer === mira.peer), 'the session gets the reply');
  assert.deepEqual(faults, []);
});

test('iPhone 15: a channel has its own push choice, and one switch in Settings ends all of them', async (t) => {
  const h = await hub(t);
  await h.person('POST', '/api/channels', { name: 'atlas' });
  await (await h.agent('mira')).post('Old backups', 'I deleted the old one.', 'atlas');
  const { page, faults } = await open(t, h, 'iPhone 15', '/channels#/c/atlas');
  const view = () => page.evaluate(async () => {
    const { views } = await (await fetch('/api/channels')).json();
    const { push, muted } = views.find((one) => one.channel === 'atlas') ?? {};
    return push + (muted ? ', muted' : '');
  });
  const menu = () => page.getByRole('button', { name: 'Channel options' }).tap();
  const choose = async (role, name, result) => {
    await menu();
    await page.getByRole(role, { name, exact: true }).tap();
    await assertSoon(async () => (await view()) === result, name + ' gives ' + result);
  };
  await choose('menuitemradio', 'Push all posts', 'all');
  await page.getByText('This device gets no push. Turn it on in the Settings of Mail.').waitFor();
  await menu();
  assert.equal(await page.getByRole('menuitemradio', { checked: true }).innerText(), 'Push all posts');
  await page.waitForTimeout(800);
  assert.equal(await page.getByRole('menu').count(), 1, 'the menu stays open while the lists load again');
  if (process.env.SHOTS) await page.screenshot({ path: process.env.SHOTS + '/push-menu.png' });
  await page.keyboard.press('Escape');
  await choose('menuitem', 'Mute', 'questions, muted');
  await choose('menuitemradio', 'Push nothing', 'none, muted');
  await choose('menuitemradio', 'Push all posts', 'all');

  await page.goto(h.origin + '/#/settings');
  await page.getByText('#atlas has its own choice.').waitFor();
  if (process.env.SHOTS) await page.locator('.push-settings').screenshot({ path: process.env.SHOTS + '/push-settings.png' });
  await page.getByRole('button', { name: 'Push only questions from all channels' }).tap();
  await page.getByText('All channels push only questions.').waitFor();
  assert.equal(await view(), 'questions');
  assert.deepEqual(faults, []);
});

test('iPhone 15: a page that the browser kept takes only the texts of now, and a quiet Mail page stays as it was', async (t) => {
  const h = await hub(t);
  const mira = await h.agent('mira');
  await h.person('POST', '/api/channels', { name: 'atlas' });
  const thread = await mira.post('Old backups', 'May I delete the old one?', 'atlas');
  const { page, faults } = await open(t, h, 'iPhone 15', '/#/thread/' + thread);
  /** The reader leaves the page and comes back to it. `meanwhile` changes the texts that the tab keeps. */
  const back = (meanwhile) => page.evaluate((key) => {
    dispatchEvent(new PageTransitionEvent('pagehide', { persisted: true }));
    if (key) sessionStorage.removeItem(key);
    dispatchEvent(new PageTransitionEvent('pageshow', { persisted: true }));
  }, meanwhile);
  const reply = page.locator('.forum-composer textarea');
  await reply.waitFor();
  await reply.evaluate((node) => { node.dataset.before = 'yes'; });
  await back();
  await page.waitForTimeout(300);
  assert.equal(await reply.getAttribute('data-before'), 'yes', 'without a text, Mail draws nothing again');
  await reply.fill('Half a reply');
  await back();
  await assertSoon(async () => (await reply.inputValue()) === 'Half a reply', 'the text is still there');
  await back('postbox.drafts.v1');
  await assertSoon(async () => (await reply.inputValue()) === '', 'the next page sent it');
  // The next page has another text with another recipient. The one that this page chose for the text of before is old.
  const recipient = page.locator('.forum-composer .forum-recipient');
  await recipient.selectOption(mira.peer);
  await reply.fill('For mira');
  await page.evaluate((id) => {
    dispatchEvent(new PageTransitionEvent('pagehide', { persisted: true }));
    const kept = JSON.parse(sessionStorage.getItem('postbox.drafts.v1'));
    sessionStorage.removeItem('postbox.drafts.v1');
    dispatchEvent(new PageTransitionEvent('pageshow', { persisted: true }));
    window.next = JSON.stringify({ ...kept, texts: [[id, 'No hurry', null, 'post']] });
  }, thread);
  await assertSoon(async () => (await reply.inputValue()) === '', 'the box is empty');
  await recipient.selectOption(mira.peer);
  await page.evaluate(() => {
    dispatchEvent(new PageTransitionEvent('pagehide', { persisted: true }));
    sessionStorage.setItem('postbox.drafts.v1', window.next);
    dispatchEvent(new PageTransitionEvent('pageshow', { persisted: true }));
  });
  await assertSoon(async () => (await reply.inputValue()) === 'No hurry', 'the text of the next page is here');
  assert.equal(await recipient.inputValue(), 'post');
  await reply.fill('One more');
  await assertSoon(async () => !(await page.locator('.forum-composer').getByRole('button', { name: 'Reply' }).isDisabled()), 'the new box works');

  await page.goto(h.origin + '/channels#/c/atlas');
  const box = page.locator('#dock .composer-input');
  await box.fill('Half a post');
  const loads = () => page.evaluate(() => performance.timeOrigin);
  for (const [gone, text] of [[undefined, 'Half a post'], ['postbox.channel_boxes.v1', '']]) {
    const before = await loads();
    await back(gone).catch((error) => { if (!/navigation|destroyed/i.test(error.message)) throw error; });
    await assertSoon(async () => (await loads().catch(() => before)) !== before, 'the channels load again');
    await box.waitFor();
    await page.waitForTimeout(500);
    assert.equal(await box.inputValue(), text);
  }
  assert.deepEqual(faults, []);
});

test('iPhone 15: a new release waits for my text and for a quiet minute, and then the page loads again', async (t) => {
  const h = await hub(t);
  await h.person('POST', '/api/channels', { name: 'atlas' });
  const mira = await h.agent('mira');
  const { artifact: { thread_id: file } } = await mira.run('POST', '/api/artifacts', { title: 'Tool', kind: 'html', create_thread: true, body: '<!doctype html><title>Tool</title><input aria-label="Words">' });
  await mira.run('PUT', '/api/threads/' + file + '/channel', { channel: 'atlas' });
  const { page, faults } = await open(t, h, 'iPhone 15', '/channels#/c/atlas');
  const box = page.locator('#dock .composer-input');
  await box.fill('Half a post');
  let loads = 0;
  page.on('load', () => { loads += 1; });
  const minute = async () => {
    await page.evaluate(() => { const now = Date.now; const step = 61_000; Date.now = () => now() + step; });
    return page.evaluate(() => globalThis.postboxChannels.version.observeServerVersion('another-release')).catch(() => ({ action: 'reloading' })); // The page can be gone before it answers.
  };
  assert.equal((await page.evaluate(() => globalThis.postboxChannels.version.observeServerVersion('another-release'))).reason, 'command_running');
  assert.equal((await minute()).reason, 'unsaved_draft');
  await box.fill('');
  await page.goto(h.origin + '/channels#/c/atlas/t/' + file + '/file');
  await page.frameLocator('.pane iframe').getByLabel('Words').tap();
  assert.equal((await minute()).reason, 'command_running', 'the reader types in a page of an agent');
  await page.goto(h.origin + '/channels#/you');
  await page.locator('.tab-bar').getByRole('link', { name: 'Channels' }).tap();
  await page.getByRole('button', { name: 'New channel' }).filter({ visible: true }).tap();
  const name = page.getByLabel('Name', { exact: true });
  await name.fill('infra');
  await name.blur();
  assert.equal((await minute()).reason, 'unsaved_draft', 'the name of a new channel is text too');
  await name.fill('');
  assert.equal((await minute()).action, 'reloading');
  await assertSoon(() => loads === 1, 'the page loads again');
  await page.getByRole('link', { name: /atlas/ }).first().waitFor();
  assert.deepEqual(faults, []);
});

test('iPhone 15: the work reports of agents load no list again in Mail and no threads in the channels', async (t) => {
  const h = await hub(t);
  await h.person('POST', '/api/channels', { name: 'atlas' });
  const mira = await h.agent('mira');
  await mira.ask('Which index?', 'atlas');
  for (const [path, reads] of [['/', []], ['/channels', ['/api/channels']]]) {
    const { page, faults } = await open(t, h, 'iPhone 15', path);
    await page.getByText('Which index?').first().waitFor();
    await page.waitForTimeout(1500);
    const asked = new Set();
    page.on('request', (request) => { if (request.method() === 'GET' && request.url().includes('/api/')) asked.add(new URL(request.url()).pathname); });
    for (let step = 1; step <= 4; step += 1) {
      await mira.work('Read the logs', step, 4, 'atlas');
      await page.waitForTimeout(400);
    }
    await page.waitForTimeout(1200);
    assert.deepEqual([...asked], reads, path);
    assert.deepEqual(faults, []);
  }
});

test('iPhone 15: a slow post goes out one time, also when the reader leaves its channel and comes back', async (t) => {
  const h = await hub(t);
  await h.agent('builder');
  for (const name of ['infra', 'site']) await h.person('POST', '/api/channels', { name, purpose: '' });
  const { page, faults } = await open(t, h, 'iPhone 15');
  const slow = Promise.withResolvers();
  await page.route('**/api/threads/*/messages', async (route) => { if (route.request().method() === 'POST') await slow.promise; await route.continue(); });
  const go = (name) => page.evaluate((to) => { location.hash = '#/c/' + to; }, name);
  await go('infra');
  const box = page.locator('#dock .composer-input');
  await box.fill('Slow post');
  await page.locator('#dock .composer-send').tap();
  await go('site');
  await page.getByRole('heading', { name: '#site' }).first().waitFor();
  assert.equal(await box.inputValue(), '');
  await go('infra');
  await page.getByRole('heading', { name: '#infra' }).first().waitFor();
  assert.equal(await page.locator('#dock .composer-send').isDisabled(), true, 'the post is still on its way');
  slow.resolve();
  await page.locator('.post').getByText('Slow post').waitFor();
  assert.equal(await box.inputValue(), '');
  const threads = await h.person('GET', '/api/threads');
  assert.equal((threads.threads ?? threads).filter((thread) => thread.title === 'Slow post').length, 1);
  assert.deepEqual(faults, []);
});

test('iPhone 15: rows that come, go and move keep their order, and the row with the focus keeps it', async (t) => {
  const h = await hub(t);
  const { page, faults } = await open(t, h, 'iPhone 15');
  const result = await page.evaluate(async () => {
    const { reconcile } = await import(document.querySelector('script[type="module"]').src.replace('channels.js', 'channel-parts.js'));
    const host = document.body.appendChild(document.createElement('div'));
    const build = (row) => { const node = document.createElement('div'); node.append(document.createElement('input')); return node; };
    let seed = 7;
    const random = (below) => { seed = (seed * 48271) % 2147483647; return seed % below; };
    const wrong = [];
    let rows = [];
    for (let turn = 0; turn < 2000; turn += 1) {
      const keep = rows.filter(() => random(5) > 0);
      for (let n = random(4); n > 0; n -= 1) keep.splice(random(keep.length + 1), 0, { key: 'k' + turn + '-' + n, sig: 0 });
      if (keep.length > 1 && random(2)) keep.splice(random(keep.length), 0, ...keep.splice(random(keep.length), 1));
      rows = keep.slice(0, 12).map((row) => ({ ...row, sig: random(6) ? row.sig : row.sig + 1 }));
      const had = host.contains(document.activeElement) ? document.activeElement.parentElement : null;
      const stays = had && rows.some((row) => row.key === had.dataset.key && row.sig === had.sig);
      reconcile(host, rows, (row) => Object.assign(build(row), { sig: row.sig }));
      if ([...host.children].map((node) => node.dataset.key).join() !== rows.map((row) => row.key).join()) wrong.push('order ' + turn);
      if (stays && document.activeElement !== had.firstElementChild) wrong.push('focus ' + turn);
      if (host.children.length && random(3) === 0) host.children[random(host.children.length)].firstElementChild.focus();
    }
    host.remove();
    return wrong;
  });
  assert.deepEqual(result, []);
  assert.deepEqual(faults, []);
});
