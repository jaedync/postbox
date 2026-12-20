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
  return { origin, password, request };
}

async function signIn(page, origin, password) {
  await page.goto(origin);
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
const waitForTitle = (page, title, timeout) => page.waitForFunction(t => document.title === t, title, { timeout });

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

async function open(t, h, profile, silent) {
  const context = await browser.newContext({ ...pw.devices[profile], serviceWorkers: "block" });
  t.after(() => context.close());
  const page = await context.newPage();
  page.setDefaultTimeout(10_000);
  await page.route(url => url.origin !== h.origin, route => route.abort());
  // A held stream request never opens and never errors, like a stream on a suspended phone.
  const held = [];
  await page.route("**/api/events?**", route => silent ? held.push(route) : route.fallback());
  t.after(async () => { for (const route of held.splice(0)) await route.abort().catch(() => {}); });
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
  // Linux WebKit fires one "online" event about 1.5 s after load. The app reloads its lists then.
  await page.waitForTimeout(2500);
  return page;
}

for (const profile of ["iPhone 15", "iPad Pro 11"]) {
  test(profile + ": a live request marks the title, icon and rows, and answering clears them", async t => {
    const h = await hub(t);
    const page = await open(t, h, profile, false);
    assert.equal(await page.title(), "Postbox");
    const plainIcons = await iconState(page);
    assert.ok(plainIcons.length >= 2 && plainIcons.every(href => !href.startsWith("data:")), String(plainIcons));
    const started = Date.now();
    await h.request();
    await waitForTitle(page, "(1) Postbox", 3000);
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
    await waitForTitle(page, "Postbox", 3000);
    assert.deepEqual(await iconState(page), plainIcons, "the original icons return");
    console.log(profile, "live request shown in " + liveMs + " ms");
  });

  test(profile + ": returning from the background shows a request the silent stream missed", async t => {
    const h = await hub(t);
    const page = await open(t, h, profile, true);
    await h.request();
    await page.waitForTimeout(1500);
    assert.equal(await page.title(), "Postbox", "the silent stream delivered nothing (precondition)");
    const started = Date.now();
    await background(page, 3500);
    await waitForTitle(page, "(1) Postbox", 3000);
    await page.locator(".request-row").first().waitFor({ timeout: 2000 });
    console.log(profile, "shown " + (Date.now() - started - 3500) + " ms after return");
  });
}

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
  // The second read, if any, is the "online" event of Linux WebKit (see open()).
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
  t.after(async () => { for (const route of held.splice(0)) await route.abort().catch(() => {}); });
  await signIn(page, h.origin, h.password);
  await page.reload();
  await page.locator('html[data-startup="ready"]').waitFor();
  // Linux WebKit fires one "online" event about 1.5 s after load. The app reloads its lists then.
  await page.waitForTimeout(2500);
  const started = Date.now();
  await h.request();
  await page.waitForTimeout(2000);
  assert.equal(await page.title(), "Postbox", "the request waits for the stream (precondition)");
  silent = false;
  await waitForTitle(page, "(1) Postbox", 60_000);
  const ms = Date.now() - started;
  assert.ok(ms > 40_000, "only the watchdog could deliver it, after " + ms + " ms");
  console.log("silent stream replaced; request shown after " + ms + " ms");
});
