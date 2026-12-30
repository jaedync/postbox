// A real hub, the CLI and a signed-in WebKit page for the tests of the stage.
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { dirname, join, resolve } from 'node:path';
import { after } from 'node:test';
import { loadPlaywright } from './ux_stability_gate.mjs';
import { webFromDisk } from './web_dir.mjs';
import { cancelledFetch } from './webkit-errors.mjs';

const target = resolve(process.env.CARGO_TARGET_DIR || join(import.meta.dirname, '../../target'));
export const binary = resolve(process.env.POSTBOX_BIN || join(target, 'debug/postbox'));
const shots = process.env.STAGE_SHOTS;
if (shots) mkdirSync(shots, { recursive: true });

const { webkit, devices } = await loadPlaywright();
export const browser = await webkit.launch({ executablePath: process.env.WEBKIT_LAUNCHER });
export const home = mkdtempSync(join(process.env.TMPDIR || target, 'stage-live-'));
export const password = randomBytes(24).toString('hex');
export const hub = await startHub();
after(async () => {
  await browser.close();
  hub.child.kill();
  await once(hub.child, 'exit');
  rmSync(home, { recursive: true, force: true });
});

async function startHub() {
  const env = { HOME: home, POSTBOX_ADMIN_PASSWORD: password };
  const boot = spawnSync(binary, ['--data-dir', join(home, 'data'), 'token', 'bootstrap', '--principal', 'owner', '--label', 'stage'], { env, encoding: 'utf8' });
  assert.equal(boot.status, 0, boot.stderr);
  const socket = createServer().listen(0, '127.0.0.1');
  await once(socket, 'listening');
  const addr = `127.0.0.1:${socket.address().port}`;
  await new Promise((done) => socket.close(done));
  const child = spawn(binary, ['serve', '--mode', 'hub', '--addr', addr, '--data-dir', join(home, 'data')], { env, stdio: ['ignore', 'pipe', 'ignore'] });
  await once(child.stdout, 'data', { signal: AbortSignal.timeout(10_000) });
  return { child, origin: `http://${addr}`, token: JSON.parse(boot.stdout).token };
}

/** Writes the files into a folder of their own and publishes the folder, or its only file, or the named report. */
export function publish(name, files, ...flags) {
  const folder = join(home, name);
  for (const [path, data] of Object.entries(files)) {
    mkdirSync(dirname(join(folder, path)), { recursive: true });
    writeFileSync(join(folder, path), data);
  }
  const paths = Object.keys(files);
  const document = paths.find((path) => path === 'report.md');
  const out = spawnSync(binary, ['publish', document || paths.length === 1 ? join(folder, document || paths[0]) : folder, '--no-check', '--json', '--summary', '--title', name, ...flags],
    { env: { HOME: home, POSTBOX_SERVER: hub.origin, POSTBOX_TOKEN: hub.token }, encoding: 'utf8' });
  assert.equal(out.status, 0, out.stderr);
  const answer = JSON.parse(out.stdout);
  assert.ok(answer.artifact.id);
  return { id: answer.artifact.id, thread: answer.artifact.thread_id };
}

export const devicesUnderTest = {
  iPhone: devices['iPhone 15'],
  iPad: { ...devices['iPad Pro 11'], viewport: { width: 1024, height: 1366 } },
};

export async function signedIn(t, profile) {
  const page = await browser.newPage({ ...devicesUnderTest[profile], serviceWorkers: 'block' });
  await webFromDisk(page.context());
  page.setDefaultTimeout(12_000);
  const errors = [];
  // `serviceWorkers: 'block'` runs a script in each frame, and that script fails in a sandboxed frame.
  const blocked = (error) => /^Service Worker is disabled because the context is sandboxed/.test(error.message);
  page.on('pageerror', (error) => { if (!cancelledFetch(error) && !blocked(error)) errors.push(error.message); });
  t.after(async () => { await page.close(); assert.deepEqual(errors, []); });
  await page.goto(hub.origin + '/mail');
  await page.locator('#password-input').fill(password);
  await page.getByRole('button', { name: 'Sign in' }).tap();
  await page.locator('#password-input').waitFor({ state: 'detached' });
  return { page, errors, shot: (name) => (shots ? page.screenshot({ path: join(shots, `${profile}-${name}.png`) }) : null) };
}

export const open = async (page, id) => {
  await page.evaluate(() => document.querySelector('dialog.stage')?.setAttribute('data-old', ''));
  await page.evaluate((to) => { location.hash = to; }, `#/artifact/${id}`);
  // The current file of a thread in the list opens in its thread. Any other file opens alone.
  await page.locator('.stage[data-viewer]:not([data-old])').waitFor();
};
export const fitsPage = (page) => page.evaluate(() => document.documentElement.scrollWidth <= innerWidth && document.querySelector('#detail-pane').scrollWidth <= document.querySelector('#detail-pane').clientWidth);

/** An agent writes in a thread. */
export async function post(thread, body) {
  const answer = await fetch(`${hub.origin}/api/threads/${thread}/messages`, { method: 'POST', headers: { authorization: `Bearer ${hub.token}`, 'content-type': 'application/json' }, body: JSON.stringify({ kind: 'note', body }) });
  assert.ok(answer.ok, String(answer.status));
}
