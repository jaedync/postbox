// A mock hub that a test controls, and a signed-in WebKit page with touch at the iPhone and iPad sizes.
// Use the Playwright and WebKit overrides from touch_gate.mjs. TOUCH_WEB_ROOT tests the web files of another folder.
import assert from 'node:assert/strict';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { loadPlaywright, startUxMockServer } from './ux_stability_gate.mjs';
import { makeTouchData } from './touch_gate.mjs';
import { cancelledFetch } from './webkit-errors.mjs';

const { webkit, devices } = await loadPlaywright();
const root = process.env.TOUCH_WEB_ROOT || fileURLToPath(new URL('../', import.meta.url));
const shots = process.env.SESSION_SHOTS;
if (shots) mkdirSync(shots, { recursive: true });
const browser = await webkit.launch({ executablePath: process.env.WEBKIT_LAUNCHER, headless: true });
after(() => browser.close());

export const BOOTED = 'aaaaaaaa11111111';
export const NEWER = 'bbbbbbbb22222222';
export const gate = '#auth-password-input';
export const row = (id) => `.thread-row[data-thread-id="${id}"]`;
export const json = (status, body = {}) => ({ status, json: body });
export const now = () => Math.floor(Date.now() / 1000);

function fixture() {
  const data = makeTouchData();
  // Four short topics fit one screen, so a tap needs no scroll.
  data.threads = data.threads.slice(2, 6).map((thread) => ({ ...thread, summary: 'Short note.' }));
  data.threads.unshift({
    id: 'ask', title: 'Approve the release', summary: 'One question.', updated_at: now(), message_count: 0,
    artifact_id: 'ask-form', artifact_kind: 'form', artifact_rev: 1, artifact_server_rev: 1, participants: [],
    record: { state: { phase: 'inbox' }, approval: { pending: true } }, delivery: { stage: 'waiting_human', artifact_id: 'ask-form' },
  });
  data.timelines.ask = { messages: [], participants: [], events: [], reads: [] };
  data.artifacts['ask-form'] = {
    artifact: { id: 'ask-form', title: 'Approve the release', thread_id: 'ask', kind: 'form', current_rev: 1, server_rev: 1 },
    revision: { rev: 1, payload: { fields: [{ id: 'notes', kind: 'text', label: 'Notes' }] } },
  };
  return data;
}

/** The mock hub, with a session that the test can end and a UI version that it can change. */
async function openHub(profile) {
  const data = fixture();
  const mock = await startUxMockServer(root, data);
  const page = await browser.newPage({ ...devices[profile], serviceWorkers: 'block' });
  page.setDefaultTimeout(5000);
  const hub = { data, mock, page, ended: false, endsAt: null, refuses: null, version: null, answers: new Map(), sent: [], errors: [] };
  // `serviceWorkers: 'block'` runs a script in each frame, and that script fails in a sandboxed frame.
  const blockedSw = (error) => /^Service Worker is disabled because the context is sandboxed/.test(error.message);
  page.on('pageerror', (error) => { if (!cancelledFetch(error) && !blockedSw(error)) hub.errors.push(error.message); });
  await page.route((url) => url.pathname === '/', async (route) => {
    const res = await route.fetch();
    await route.fulfill({ response: res, body: (await res.text()).replaceAll('__POSTBOX_UI_VERSION__', BOOTED) });
  });
  await page.route((url) => url.pathname.startsWith('/api/'), async (route) => {
    const request = route.request();
    const { pathname } = new URL(request.url());
    if (request.method() !== 'GET') hub.sent.push(pathname);
    if (request.method() !== 'GET' && hub.endsAt?.test(`${request.method()} ${pathname}`)) hub.ended = true;
    // The refusal itself names the newer version, so the page learns about it from the failed command.
    if (request.method() !== 'GET' && hub.refuses?.test(pathname)) {
      hub.version = NEWER;
      return route.fulfill({ ...json(500, { error: 'disk full' }), headers: { 'x-postbox-ui-version': NEWER } });
    }
    const answer = await hub.answers.get(pathname)?.(route);
    if (answer) return route.fulfill(answer);
    if (pathname === '/api/auth/lan-session') return route.fulfill(json(403, { error: 'sign in with the password' }));
    if (pathname === '/api/auth/login') hub.ended = false;
    else if (hub.ended) return route.fulfill(json(401, { error: 'unauthorized' }));
    if (pathname === '/api/events' || !hub.version) return route.fallback();
    const res = await route.fetch();
    return route.fulfill({ response: res, headers: { ...res.headers(), 'x-postbox-ui-version': hub.version } });
  });
  await page.addInitScript(() => {
    window.EventSource = class extends EventSource {
      constructor(...args) {
        super(...args);
        window.eventStream = this;
      }
    };
  });
  await page.goto(`${mock.url}/`);
  await page.locator(row('review-2')).waitFor();
  await page.locator('[data-sync="live"]').first().waitFor({ state: 'attached' });
  await page.evaluate(() => { window.firstDocument = true; });
  hub.notice = page.locator('#notice-bar');
  hub.sentTo = (part) => hub.sent.filter((path) => path.endsWith(part));
  hub.reloaded = () => page.waitForFunction(() => !window.firstDocument && document.documentElement.dataset.startup === 'ready');
  // The page sets postboxReloadPending before it reloads.
  hub.sameDocument = () => page.evaluate(() => window.firstDocument === true && !window.postboxReloadPending);
  /** The page handles an answer before it draws the next frames. */
  hub.drawn = () => page.evaluate(() => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(() => done()))));
  /** Sends events of the hub. It ends after the page handled the last one: this listener is younger than those of the page. */
  hub.emit = async (...events) => {
    const [last] = events.at(-1);
    await page.evaluate((name) => {
      window.lastEvent = new Promise((done) => window.eventStream.addEventListener(name, () => done(), { once: true }));
    }, last);
    for (const [name, payload] of events) mock.emitSse(name, payload);
    await page.evaluate(() => window.lastEvent);
  };
  hub.openTopic = async (id) => {
    await page.evaluate((to) => { location.hash = to; }, `#/thread/${id}`);
    await page.locator(`.thread-detail[data-thread-id="${id}"]`).waitFor();
  };
  hub.tapTopic = async (id) => {
    await page.locator(`${row(id)} .thread-row-main`).tap();
    await page.locator(`.thread-detail[data-thread-id="${id}"]`).waitFor();
  };
  /** The conversation in the Agents view. */
  hub.openConversation = async (id) => {
    await page.evaluate(() => { location.hash = '#/agents'; });
    await page.locator(`.forum-topic-row[data-convo-key="thread:${id}"]`).tap();
    await page.locator(`.agent-forum-stream[data-thread-id="${id}"] [data-message-id]`).first().waitFor();
  };
  /** An artifact without a topic. */
  hub.openArtifact = async (kind, payload, more = {}) => {
    data.artifacts.alone = {
      artifact: { id: 'alone', title: 'Alone', thread_id: null, kind, current_rev: 1, server_rev: 1, updated_at: now() }, revision: { rev: 1, payload }, ...more,
    };
    await page.evaluate(() => { location.hash = '#/artifact/alone'; });
    await page.locator('.standalone-artifact-detail').waitFor();
  };
  hub.select = async (...ids) => {
    await page.locator('.mail-select-toggle-btn').filter({ visible: true }).first().tap();
    for (const id of ids) await page.locator(`${row(id)} .row-check-btn`).tap();
  };
  hub.bulk = (name) => page.locator('.bulk-command').filter({ hasText: name }).tap();
  hub.signIn = async () => {
    await page.locator(gate).fill('secret');
    await page.locator('.auth-submit-btn').tap();
    await page.locator(gate).waitFor({ state: 'detached' });
  };
  hub.settings = async () => {
    await page.evaluate(() => { location.hash = '#/settings'; });
    await page.locator('#settings-signout-btn').waitFor();
  };
  /** The page reads a newer version from another answer of the hub. */
  hub.announce = async () => {
    hub.version = NEWER;
    const read = page.waitForResponse((res) => new URL(res.url()).pathname === '/api/threads');
    hub.mock.emitSse('thread_updated', { thread_id: 'review-3' });
    await (await read).finished();
    await hub.drawn();
  };
  hub.shot = async (name) => {
    if (!shots) return;
    // A notice or a screen that still moves in is not what the reader sees. A spinner never ends.
    await page.waitForFunction(() => document.getAnimations()
      .every(({ playState, effect }) => playState !== 'running' || effect.getComputedTiming().endTime === Infinity));
    await page.screenshot({ path: join(shots, `${profile.replaceAll(' ', '-')}-${name}.png`) });
  };
  return hub;
}

export const profiles = ['iPhone 15', 'iPad Pro 11'];

/** Registers tests that each get a hub and a page of their own. */
export const scenarios = (profile) => (name, run) => test(`${profile}: ${name}`, async () => {
  const hub = await openHub(profile);
  try {
    await run(hub);
    assert.deepEqual(hub.errors, []);
  } finally {
    // A request that still runs has no page to answer.
    await hub.page.unrouteAll({ behavior: 'ignoreErrors' });
    await hub.page.close();
    hub.mock.closeAll();
  }
});
