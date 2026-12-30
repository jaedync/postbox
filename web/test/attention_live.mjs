// cargo build --bin postbox && node --test web/test/attention_live.mjs
// A real hub and WebKit touch profiles: the tab title, tab icon and Needs you rows follow
// requests live, after a silent stream, and after the page returns from the background.
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:net";
import { join, resolve } from "node:path";
import { after, before, test } from "node:test";

const target = resolve(process.env.CARGO_TARGET_DIR || join(import.meta.dirname, "../../target"));
const binary = resolve(process.env.POSTBOX_BIN || join(target, "debug/postbox"));
let pw, browser;

before(async () => {
  assert.ok(existsSync(binary), "Build postbox or set POSTBOX_BIN before running this test");
  mkdirSync(target, { recursive: true });
  pw = await import(process.env.PLAYWRIGHT_MODULE || "playwright-core");
  pw = pw.default || pw;
  browser = await pw.webkit.launch({ executablePath: process.env.WEBKIT_LAUNCHER });
});
after(() => browser?.close());

async function hub(t) {
  const dir = mkdtempSync(join(target, "attention-live-"));
  const password = randomBytes(24).toString("hex");
  const env = { HOME: dir, POSTBOX_ADMIN_PASSWORD: password };
  let child;
  t.after(async () => {
    if (child?.pid && child.exitCode === null && child.signalCode === null) {
      const exited = once(child, "exit");
      child.kill();
      await exited;
    }
    rmSync(dir, { recursive: true, force: true });
  });
  const boot = spawnSync(binary, ["--data-dir", dir, "token", "bootstrap", "--principal", "owner", "--label", "live"], { env, encoding: "utf8" });
  assert.equal(boot.status, 0, "Failed to bootstrap the isolated hub");
  const human = JSON.parse(boot.stdout).token;
  const socket = createServer().listen(0, "127.0.0.1");
  await once(socket, "listening");
  const addr = "127.0.0.1:" + socket.address().port;
  await new Promise((done, fail) => socket.close(err => err ? fail(err) : done()));
  const origin = "http://" + addr;
  child = spawn(binary, ["serve", "--mode", "hub", "--addr", addr, "--data-dir", dir], { env, stdio: ["ignore", "pipe", "ignore"] });
  const [banner] = await once(child.stdout, "data", { signal: AbortSignal.timeout(10_000) });
  assert.ok(banner.toString().includes("listening (mode=hub) on " + origin));
  async function api(path, body, token) {
    const res = await fetch(origin + path, {
      method: body ? "POST" : "GET", redirect: "error", signal: AbortSignal.timeout(10_000),
      headers: { Authorization: "Bearer " + token, "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
    assert.ok(res.ok, path + " returned " + res.status);
    return res.json();
  }
  const { token: agent } = await api("/api/tokens", { scope: "agent", label: "worker" }, human);
  let n = 0;
  async function request() {
    n += 1;
    const { id } = await api("/api/threads", { slug: "decide-" + n, title: "Decision " + n }, agent);
    const command = "/api/threads/" + id + "/command";
    await api(command, { action: "claim" }, agent);
    await api("/api/artifacts", { title: "Decision " + n, kind: "form", thread_id: id,
      payload: { fields: [{ id: "go", type: "choice", label: "Go ahead?", required: true, options: ["Yes", "No"] }] } }, agent);
    await api(command, { action: "ask_human" }, agent);
    return id;
  }
  const report = (body, id) => api('/api/artifacts', {
    title: 'Summary', kind: 'markdown', body, ...(id ? { artifact_id: id } : { create_thread: true }),
  }, agent);
  const reply = id => api(`/api/threads/${id}/messages`, { kind: 'comment', body: 'New finding' }, agent);
  return { origin, password, request, report, reply, list: () => api('/api/threads', undefined, human) };
}

async function signIn(page, origin, password) {
  await page.goto(origin + '/mail');
  try {
    await page.locator("#password-input").fill(password);
  } catch {
    throw new Error("Could not fill the hub sign-in form");
  }
  // The sign-in page is already ready. Wait for the list of the signed-in reload.
  const list = page.waitForResponse(r => new URL(r.url()).pathname === "/api/threads" && r.ok());
  await page.getByRole("button", { name: "Sign in" }).tap();
  await list;
  await page.locator('html[data-startup="ready"]').waitFor();
  await page.locator("#password-input").waitFor({ state: "detached" });
}

const iconState = page => page.evaluate(() => Array.from(document.head.querySelectorAll('link[rel~="icon"]'), l => l.href.slice(0, 22)));
// The title starts with the number of open requests, for example "(1) Inbox · Postbox".
const titleCount = async page => Number(/^\((\d+)\) /.exec(await page.title())?.[1] ?? 0);
const waitForCount = (page, count, timeout) =>
  page.waitForFunction(n => Number(/^\((\d+)\) /.exec(document.title)?.[1] ?? 0) === n, count, { timeout });

async function background(page, ms) {
  await page.evaluate(() => {
    window.__visibility = "hidden";
    Object.defineProperty(Document.prototype, "visibilityState", { configurable: true, get: () => window.__visibility });
    document.dispatchEvent(new Event("visibilitychange"));
  });
  await page.waitForTimeout(ms);
  await page.evaluate(() => {
    window.__visibility = "visible";
    document.dispatchEvent(new Event("visibilitychange"));
  });
}

async function abortHeldRoute(route) {
  try {
    await route.abort();
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    if (!/closed|already handled|intercepted|aborted/i.test(msg)) {
      throw err;
    }
  }
}

async function open(t, h, profile, silent) {
  const context = await browser.newContext({ ...pw.devices[profile], serviceWorkers: "block" });
  t.after(() => context.close());
  const page = await context.newPage();
  page.setDefaultTimeout(10_000);
  await page.route(url => url.origin !== h.origin, route => route.abort());
  // A held stream request never opens and never errors, like a stream on a suspended phone.
  const held = [];
  await page.route("**/api/events?**", route => silent ? held.push(route) : route.fallback());
  t.after(async () => { for (const route of held.splice(0)) await abortHeldRoute(route); });
  if (process.env.ATTN_DEBUG) {
    page.on("console", m => { if (/^(LIST|VIS)/.test(m.text())) console.log("CONSOLE", m.text().slice(0, 900)); });
    await page.addInitScript(() => {
      const original = window.fetch;
      window.fetch = function (input, init) {
        if (String(input).endsWith("/api/threads")) console.log("LIST " + Math.round(performance.now()) + " " + new Error().stack.split("\n").slice(1, 9).join(" | "));
        return original.apply(this, arguments);
      };
      document.addEventListener("visibilitychange", () => console.log("VIS " + document.visibilityState + " " + Math.round(performance.now())));
    });
  }
  await signIn(page, h.origin, h.password);
  // Start as a returning reader: sign-in itself reads the list several times.
  await page.reload();
  await page.locator('html[data-startup="ready"]').waitFor();
  // Include Linux WebKit's unsolicited online event, about 1.5 s after load.
  await page.waitForTimeout(2500);
  return page;
}

for (const profile of ["iPhone 15", "iPad Pro 11"]) {
  test(profile + ": a live request marks the title, icon and rows, and answering clears them", async t => {
    const h = await hub(t);
    const page = await open(t, h, profile, false);
    assert.equal(await titleCount(page), 0);
    const plainIcons = await iconState(page);
    assert.ok(plainIcons.length >= 2 && plainIcons.every(href => !href.startsWith("data:")), String(plainIcons));
    const started = Date.now();
    await h.request();
    await waitForCount(page, 1, 3000);
    const liveMs = Date.now() - started;
    await page.locator(".request-row").first().waitFor({ timeout: 2000 });
    assert.deepEqual(await iconState(page), ["data:image/png;base64,"]);
    if (profile === "iPhone 15") await page.locator(".request-row .thread-row-main").first().tap();
    else await page.locator(".request-row").first().tap();
    const form = page.locator(".postbox-form");
    await form.waitFor();
    await form.getByText("Yes", { exact: true }).tap();
    await form.getByRole("button", { name: "Submit", exact: true }).tap();
    await page.locator(".answer-receipt").waitFor();
    await waitForCount(page, 0, 3000);
    assert.deepEqual(await iconState(page), plainIcons, "the original icons return");
    console.log(profile, "live request shown in " + liveMs + " ms");
  });

  test(profile + ": returning from the background shows a request the silent stream missed", async t => {
    const h = await hub(t);
    const page = await open(t, h, profile, true);
    await h.request();
    await page.waitForTimeout(1500);
    assert.equal(await titleCount(page), 0, "the silent stream delivered nothing (precondition)");
    const started = Date.now();
    await background(page, 3500);
    await waitForCount(page, 1, 3000);
    await page.locator(".request-row").first().waitFor({ timeout: 2000 });
    console.log(profile, "shown " + (Date.now() - started - 3500) + " ms after return");
  });
}

async function controlledPage(t, h, fakeSource = false) {
  const page = await browser.newPage({ ...pw.devices['iPhone 15'], serviceWorkers: 'block' });
  t.after(() => page.close());
  page.setDefaultTimeout(5000);
  const login = await page.request.post(h.origin + '/api/auth/login', { data: { password: h.password } });
  assert.equal(login.status(), 200);
  await page.addInitScript(fake => {
    // Suppress WebKit's unsolicited online event. Only the tested stimulus can refresh the page.
    window.addEventListener('online', e => e.stopImmediatePropagation(), true);
    window.restorePage = () => window.dispatchEvent(new PageTransitionEvent('pageshow', { persisted: true }));
    if (!fake) return;
    window.sources = [];
    window.EventSource = class extends EventTarget {
      constructor() {
        super();
        window.sources.push(this);
        if (window.sources.length === 1) queueMicrotask(() => this.onopen());
      }
      close() { this.closed = true; }
      update() { this.dispatchEvent(new MessageEvent('thread_updated', { data: '{}' })); }
    };
  }, fakeSource);
  return page;
}

test('a zero-post report and its revision remain unread until opened or marked read', async t => {
  const h = await hub(t);
  const page = await controlledPage(t, h);
  await page.goto(h.origin + '/mail#/mail/artifacts');
  await page.locator('[data-sync="live"]').first().waitFor({ state: 'attached' });
  const { artifact } = await h.report('First result');
  const badge = page.locator('#mobile-tab-artifacts-badge');
  const row = page.locator('.thread-row-main');
  await row.waitFor();
  assert.equal(await badge.innerText(), '1');
  const firstRead = page.waitForResponse(`**/api/artifacts/${artifact.id}/read`);
  await row.tap();
  assert.equal((await firstRead).status(), 200);
  await page.getByRole('button', { name: 'Back to Artifacts' }).tap();
  await badge.waitFor({ state: 'hidden' });
  assert.equal((await h.list())[0].artifact_unread, false);
  await h.report('Another result', artifact.id);
  await badge.filter({ hasText: /^1$/ }).waitFor();
  await h.reply(artifact.thread_id);
  await page.reload();
  await row.waitFor();
  assert.equal(await badge.innerText(), '1', 'count a report and its new post only once');
  const writes = Promise.all([page.waitForResponse(`**/api/artifacts/${artifact.id}/read`),
    page.waitForResponse(`**/api/threads/${artifact.thread_id}/read`)]);
  await page.getByRole('button', { name: 'Mark all read' }).tap();
  assert.ok((await writes).every(response => response.ok()));
  const [thread] = await h.list();
  assert.equal(thread.artifact_rev, 2);
  assert.equal(thread.artifact_unread, false);
  assert.equal(thread.unread_for_human, false);
});

test('the first stream reconciles requests made after the initial list read', async t => {
  const h = await hub(t);
  const page = await controlledPage(t, h);
  const held = Promise.withResolvers();
  await page.route('**/api/events?**', route => held.resolve(route), { times: 1 });
  let lists = 0;
  page.on('request', req => { if (new URL(req.url()).pathname === '/api/threads') lists++; });
  await page.goto(h.origin + '/mail');
  await page.locator('html[data-startup="ready"]').waitFor();
  const stream = await held.promise;
  await h.request();
  assert.equal(await titleCount(page), 0);
  await stream.continue();
  await page.locator('[data-sync="live"]').first().waitFor({ state: 'attached' });
  await waitForCount(page, 1, 3000);
  assert.equal(lists, 2);
});

test('a list 401 stops pending refreshes and stale frames cannot dismiss sign-in', async t => {
  const h = await hub(t);
  await h.request();
  const page = await controlledPage(t, h, true);
  await page.goto(h.origin + '/mail');
  await waitForCount(page, 1, 3000);
  await page.waitForFunction(() => window.sources.length === 1);
  const refreshed = page.waitForResponse('**/api/profile-photos');
  await page.evaluate(() => window.sources[0].update());
  await (await refreshed).finished();
  assert.equal(await page.title(), '(1) Inbox · Postbox', 'a later refresh keeps the count');
  await page.evaluate(() => { location.hash = '#/settings'; });
  await page.waitForFunction(() => document.title === '(1) Settings · Postbox');
  await page.goBack();
  await page.waitForFunction(() => document.title === '(1) Inbox · Postbox');
  let lists = 0;
  await page.route('**/api/threads', route => {
    if (++lists === 1) return route.fulfill({ status: 401, json: {} });
    // A second read would mask the effects of the stale frame.
  });
  await page.evaluate(() => { window.sources[0].update(); window.restorePage(); });
  await page.locator('#auth-password-input').waitFor();
  await page.evaluate(() => window.sources[0].update());
  // Advance beyond the 120 ms coalescing window.
  await page.waitForTimeout(250);
  assert.equal(await titleCount(page), 0);
  assert.ok(await page.locator('#auth-password-input').isVisible());
  assert.ok(await page.evaluate(() => window.sources[0].closed));
  assert.equal(lists, 1);
});

test('a successful list refresh cannot make a flapping stream Live', async t => {
  const h = await hub(t);
  const page = await controlledPage(t, h, true);
  await page.goto(h.origin + '/mail');
  await page.locator('[data-sync="live"]').first().waitFor({ state: 'attached' });
  for (let i = 0; i < 3; i++) {
    await page.evaluate(i => {
      const source = window.sources[i];
      if (i) source.onopen();
      source.dispatchEvent(new MessageEvent('heartbeat'));
      source.onerror();
    }, i);
    await page.waitForFunction(n => window.sources.length === n, i + 2);
  }
  await page.evaluate(() => {
    window.sources[3].onopen();
    window.sources[3].dispatchEvent(new MessageEvent('heartbeat'));
  });
  const status = () => page.locator('#sync-status').getAttribute('data-sync');
  assert.equal(await status(), 'offline');
  const refreshed = page.waitForResponse('**/api/trash');
  await page.evaluate(() => window.restorePage());
  await (await refreshed).finished();
  assert.equal(await status(), 'offline', 'HTTP success does not prove the stream');
  await page.evaluate(() => window.sources[3].update());
  assert.equal(await status(), 'live');
});

test('a list retry during the first dwell heals when a later heartbeat proves the stream', async t => {
  const h = await hub(t);
  const page = await controlledPage(t, h, true);
  await page.clock.install();
  await page.goto(h.origin + '/mail');
  const badge = page.locator('#sync-status');
  await page.locator('[data-sync="live"]').first().waitFor({ state: 'attached' });
  await page.evaluate(() => window.sources[0].dispatchEvent(new MessageEvent('heartbeat')));
  await page.route('**/api/threads', route => route.fulfill({ status: 503, json: {} }), { times: 1 });
  await page.evaluate(() => window.restorePage());
  await page.locator('[data-sync="error"]').first().waitFor({ state: 'attached' });
  const refreshed = page.waitForResponse('**/api/trash');
  await badge.evaluate(node => node.click());
  await (await refreshed).finished();
  assert.equal(await badge.getAttribute('data-sync'), 'reconnecting');
  await page.clock.fastForward(4500);
  await page.evaluate(() => window.sources[0].dispatchEvent(new MessageEvent('heartbeat')));
  await page.locator('[data-sync="live"]').first().waitFor({ state: 'attached' });
});

test('a restored offline page keeps its connecting stream when HTTP finishes first', async t => {
  const h = await hub(t);
  const page = await controlledPage(t, h, true);
  await page.goto(h.origin + '/mail');
  await page.locator('[data-sync="live"]').first().waitFor({ state: 'attached' });
  await page.locator('html[data-startup="ready"]').waitFor();
  const refreshed = page.waitForResponse('**/api/trash');
  await page.evaluate(() => {
    window.dispatchEvent(new Event('offline'));
    window.restorePage();
  });
  await (await refreshed).finished();
  await page.waitForFunction(() => window.sources.length >= 2);
  assert.deepEqual(await page.evaluate(() => window.sources.map(s => !!s.closed)), [true, false]);
});

test("cold load reads the thread list at most twice", async t => {
  const h = await hub(t);
  const page = await open(t, h, "iPhone 15", false);
  const lists = [];
  page.on("request", r => { if (new URL(r.url()).pathname === "/api/threads") lists.push(Date.now()); });
  if (process.env.ATTN_DEBUG) {
    page.on("console", m => console.log("CONSOLE", m.text().slice(0, 900)));
    await page.addInitScript(() => {
      const original = window.fetch;
      window.fetch = function (input, init) {
        if (String(input).endsWith("/api/threads")) console.log("LIST " + Math.round(performance.now()) + " " + new Error().stack.split("\n").slice(1, 9).join(" | "));
        return original.apply(this, arguments);
      };
      document.addEventListener("visibilitychange", () => console.log("VIS " + document.visibilityState + " " + Math.round(performance.now())));
    });
  }
  const started = Date.now();
  await page.reload();
  await page.locator('html[data-startup="ready"]').waitFor();
  await page.waitForTimeout(2500);
  console.log("cold load list reads at ms:", lists.map(at => at - started).join(", "));
  // Read once for startup and once to close the gap before the stream opened.
  assert.ok(lists.length <= 2, "each extra read sends the whole list again");
});

test("iPhone 15: a stream that never answers is replaced without any reader action", { timeout: 90_000 }, async t => {
  const h = await hub(t);
  let silent = true;
  const context = await browser.newContext({ ...pw.devices["iPhone 15"], serviceWorkers: "block" });
  t.after(() => context.close());
  const page = await context.newPage();
  await page.route(url => url.origin !== h.origin, route => route.abort());
  const held = [];
  await page.route("**/api/events?**", route => silent ? held.push(route) : route.fallback());
  t.after(async () => { for (const route of held.splice(0)) await abortHeldRoute(route); });
  await signIn(page, h.origin, h.password);
  await page.reload();
  await page.locator('html[data-startup="ready"]').waitFor();
  // Include Linux WebKit's unsolicited online event, about 1.5 s after load.
  await page.waitForTimeout(2500);
  const started = Date.now();
  await h.request();
  await page.waitForTimeout(2000);
  assert.equal(await titleCount(page), 0, "the request waits for the stream (precondition)");
  silent = false;
  await waitForCount(page, 1, 60_000);
  const ms = Date.now() - started;
  assert.ok(ms > 40_000, "only the watchdog could deliver it, after " + ms + " ms");
  console.log("silent stream replaced; request shown after " + ms + " ms");
});
