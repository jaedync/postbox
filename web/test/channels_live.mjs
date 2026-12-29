// cargo build --bin postbox && node --test web/test/channels_live.mjs
// A real hub, two agents and a person in WebKit with touch. The person answers a form in its channel, writes in a
// thread, and the hub gives each post to one agent. POSTBOX_WEB_DIR tests the scripts of a folder on that hub.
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
    await run('POST', '/api/peers/register', { peer, display_name: name, forum_listening: true, forum_receipts: true });
    return {
      peer, run,
      work: (note, done, total, channel) => run('PUT', '/api/me/work', { state: 'working', note, channel, done, total }),
      say: (id, body, kind = 'message') => run('POST', `/api/threads/${id}/messages`, { kind, body }),
      async ask(title, channel) {
        const made = await run('POST', '/api/artifacts', { title, kind: 'form', create_thread: true, initial_phase: 'inbox', payload: { fields: [{ id: 'go', type: 'choice', label: 'Go ahead?', required: true, options: ['Yes', 'No'] }] } });
        const id = made.thread_id ?? made.artifact?.thread_id;
        await run('PUT', `/api/threads/${id}/channel`, { channel });
        return { id, artifact: made.id ?? made.artifact?.id };
      },
    };
  }
  return { origin, password, agent, person: (method, path, body) => call(method, path, body, human) };
}

async function open(t, h, profile) {
  const context = await browser.newContext({ ...pw.devices[profile], serviceWorkers: 'block' });
  t.after(() => context.close());
  await webFromDisk(context);
  assert.equal((await context.request.post(h.origin + '/api/auth/login', { data: { password: h.password } })).status(), 200);
  const page = await context.newPage();
  page.setDefaultTimeout(12_000);
  const faults = [];
  page.on('pageerror', (error) => faults.push(String(error)));
  page.on('console', (message) => { if (message.type() === 'error' && !message.text().includes('interactive-widget')) faults.push(message.text()); });
  await page.goto(h.origin + '/channels');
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

    // A new post in the channel goes to the lead or to nobody, and it becomes a thread.
    await page.locator('.pane').getByRole('button', { name: phone ? 'Back' : 'Close', exact: true }).filter({ visible: true }).tap();
    await page.locator('.dock .composer-input').first().fill('@builder what is next?');
    await page.locator('#dock').getByRole('button', { name: 'Send' }).tap();
    await page.locator('.post').getByText('what is next?').waitFor();
    const all = await h.person('GET', '/api/threads');
    const mine = (all.threads ?? all).find((thread) => thread.title.includes('what is next'));
    const { placements } = await h.person('GET', '/api/channels');
    assert.equal(placements[mine.id], 'infra');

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
