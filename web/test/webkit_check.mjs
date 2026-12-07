// Reusable Playwright WebKit verification for Postbox Web PWA.
// Covers Desktop (1440x900), iPad Pro 12.9 (1024x1366, hasTouch), iPhone (390x844, hasTouch),
// and a live-mode mock server exercising all v0.3 API endpoints.
// Env overrides (optional):
//   PLAYWRIGHT_MODULE - path or package name for playwright-core / playwright
//   WEBKIT_LAUNCHER   - custom WebKit executablePath wrapper if needed on host
//   SHOTS_DIR         - output directory for verification screenshots

import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const WEB_ROOT = path.resolve(__dirname, "..");
const SHOTS_DIR = process.env.SHOTS_DIR || path.join(os.tmpdir(), "postbox-webkit-shots");

const MIME = {
  ".html": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".svg": "image/svg+xml",
  ".webmanifest": "application/manifest+json",
  ".json": "application/json; charset=utf-8",
  ".webp": "image/webp",
  ".png": "image/png",
};

async function loadPlaywright() {
  const modPath = process.env.PLAYWRIGHT_MODULE || "playwright-core";
  const specifier = modPath.startsWith("/") ? pathToFileURL(modPath).href : modPath;
  const mod = await import(specifier);
  return mod.default || mod;
}

// Minimal valid 320x220 WebP fixture for verifying real <img> painting loading in WebKit.
const FIXTURE_PAINTING_WEBP = Buffer.from(
  "UklGRioAAABXRUJQVlA4TB0AAAAvP8E2AAdQ7oaXuv8BBWkbMPUvfzei/8n9v/8CAwA=",
  "base64",
);

function startStaticServer(rootDir) {
  return new Promise((resolve) => {
    const server = http.createServer((req, res) => {
      const reqUrl = new URL(req.url || "/", "http://127.0.0.1");
      let relPath = decodeURIComponent(reqUrl.pathname);
      if (relPath === "/paintings/manifest.json") {
        res.writeHead(200, { "Content-Type": "application/json; charset=utf-8" });
        res.end('{"count":1}');
        return;
      }
      if (/^\/paintings\/(?:aic|cma|met|nga|ycba)-[0-9]{1,10}\.webp$/.test(relPath)) {
        res.writeHead(200, { "Content-Type": "image/webp" });
        res.end(FIXTURE_PAINTING_WEBP);
        return;
      }
      if (relPath === "/") relPath = "/index.html";
      const filePath = path.resolve(rootDir, `.${relPath}`);
      if (!filePath.startsWith(rootDir)) {
        res.writeHead(403);
        res.end("Forbidden");
        return;
      }
      fs.readFile(filePath, (err, data) => {
        if (err) {
          res.writeHead(404);
          res.end("Not found");
          return;
        }
        const ext = path.extname(filePath).toLowerCase();
        res.writeHead(200, { "Content-Type": MIME[ext] || "application/octet-stream" });
        res.end(data);
      });
    });
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address();
      resolve({ server, url: `http://127.0.0.1:${addr.port}` });
    });
  });
}

async function auditLayoutAndTouch(page, label) {
  const report = await page.evaluate(() => {
    const overflow = document.documentElement.scrollWidth - document.documentElement.clientWidth;
    const selectors =
      "button, a[href], select, input[type='checkbox'], input[type='radio'], input[type='range'], input[type='text'], input[type='search']";
    const smallTargets = [];
    for (const el of document.querySelectorAll(selectors)) {
      const style = window.getComputedStyle(el);
      if (style.display === "none" || style.visibility === "hidden" || el.closest("[hidden]")) continue;
      if ((el.type === "checkbox" || el.type === "radio") && el.closest(".choice-item")) continue;
      // Inline prose links inside Markdown body follow WCAG 2.5.8 inline text sizing.
      if (el.tagName === "A" && el.closest(".md-p, .md-list")) continue;
      const rect = el.getBoundingClientRect();
      if (rect.width === 0 && rect.height === 0) continue;
      if (rect.right <= 0 || rect.left >= window.innerWidth) continue;
      if (rect.height < 43.5 || rect.width < 43.5) {
        smallTargets.push({
          tag: el.tagName.toLowerCase(),
          cls: el.className,
          text: (el.textContent || el.getAttribute("aria-label") || "").trim().slice(0, 40),
          width: Math.round(rect.width),
          height: Math.round(rect.height),
        });
      }
    }
    const brokenImages = [...document.querySelectorAll("img")].filter(
      (img) => img.offsetParent !== null && (!img.complete || img.naturalWidth === 0),
    ).length;

    return {
      scrollWidth: document.documentElement.scrollWidth,
      clientWidth: document.documentElement.clientWidth,
      overflow,
      smallTargets,
      brokenImages,
    };
  });

  assert.ok(
    report.overflow <= 0,
    `${label}: horizontal overflow detected (${report.scrollWidth} > ${report.clientWidth})`,
  );
  assert.equal(report.brokenImages, 0, `${label}: found broken visible <img>`);
  assert.deepEqual(
    report.smallTargets,
    [],
    `${label}: touch targets smaller than 44x44px: ${JSON.stringify(report.smallTargets)}`,
  );
  return report;
}

async function waitForCalmDisplay(page, label) {
  await page.waitForSelector('.calm[data-calm-state="Ready"]', {
    timeout: 8000,
  });
  await page.waitForSelector(".calm.done", { timeout: 4000 });
  await page.waitForTimeout(1300);

  const info = await page.evaluate(() => {
    const node = document.querySelector(".calm");
    const img = node?.querySelector(".calm-art img");
    const fallbackSvg = document.querySelector(".calm-fallback-svg");
    const cap = node?.querySelector(".calm-cap");
    const rect = img?.getBoundingClientRect();
    return {
      state: node?.dataset.calmState || "",
      paintingId: node?.dataset.paintingId || "",
      caption: (cap?.textContent || "").trim(),
      artWidth: Math.round(rect?.width || 0),
      artHeight: Math.round(rect?.height || 0),
      naturalWidth: img?.naturalWidth || 0,
      hasFallbackSvg: Boolean(fallbackSvg),
    };
  });

  assert.equal(info.state, "Ready", `${label}: expected real painting Ready state, got ${info.state}`);
  assert.equal(info.hasFallbackSvg, false, `${label}: procedural fallback SVG must not render`);
  assert.ok(info.naturalWidth > 0, `${label}: painting image must load cleanly`);
  assert.ok(info.caption.length > 10, `${label}: calm attribution caption missing`);
  assert.ok(
    info.artWidth >= 200 && info.artHeight >= 100,
    `${label}: calm art dimensions too small (${info.artWidth}x${info.artHeight})`,
  );
  return info;
}

async function runDesktopSuite(browser, baseUrl) {
  const context = await browser.newContext({
    viewport: { width: 1440, height: 900 },
    hasTouch: false,
    deviceScaleFactor: 2,
  });
  const page = await context.newPage();
  const consoleErrors = [];
  const pageErrors = [];
  page.on("console", (msg) => {
    if (msg.type() === "error") consoleErrors.push(msg.text());
  });
  page.on("pageerror", (err) => pageErrors.push(err.message));

  await page.goto(`${baseUrl}/?demo=1`, { waitUntil: "networkidle" });
  await page.waitForSelector(".thread-row");
  await page.waitForSelector(".artifact-form");

  // Verify split-pane geometry: sidebar ~220px, list ~340px, preview > 600px
  const splitMetrics = await page.evaluate(() => {
    const sb = document.querySelector("#sidebar").getBoundingClientRect();
    const lp = document.querySelector("#list-pane").getBoundingClientRect();
    const dp = document.querySelector("#detail-pane").getBoundingClientRect();
    return {
      sidebarW: Math.round(sb.width),
      listW: Math.round(lp.width),
      detailW: Math.round(dp.width),
      isSplit: document.querySelector("#workspace-pane").classList.contains("is-split"),
    };
  });
  assert.equal(splitMetrics.isSplit, true, "desktop must use split-pane mode");
  assert.equal(splitMetrics.sidebarW, 220, "desktop sidebar should be 220px");
  assert.ok(splitMetrics.listW >= 335 && splitMetrics.listW <= 345, `desktop default list width should be ~340px, got ${splitMetrics.listW}`);
  assert.ok(splitMetrics.detailW >= 800, `desktop detail pane should take remaining width, got ${splitMetrics.detailW}`);
  await auditLayoutAndTouch(page, "desktop-inbox-light");

  await page.screenshot({ path: path.join(SHOTS_DIR, "inbox-desktop-light.png") });

  // Resize handle via keyboard ArrowRight persists to localStorage
  await page.locator("#pane-resizer").focus();
  await page.keyboard.press("ArrowRight");
  await page.keyboard.press("ArrowRight");
  const resizedW = await page.evaluate(() => Number(window.localStorage.getItem("postbox_list_width")));
  assert.equal(resizedW, 388, "pane resizer should persist adjusted list width");

  // Press j to move selection to t-report -> live preview switches without hiding thread list
  await page.locator("#list-content").click({ position: { x: 4, y: 4 } });
  await page.keyboard.press("j");
  await page.waitForSelector(".artifact-markdown");
  assert.equal(await page.locator(".thread-row").count(), 3, "thread list must stay visible in split-pane");

  // Verify revision history bar (Rev 2 of 2) and Compare line diff
  const revLabel = (await page.textContent(".revision-label")).trim();
  assert.equal(revLabel, "Rev 2 of 2", "demo markdown report should show 2 revisions");
  await page.locator(".revision-compare-btn").click();
  await page.waitForSelector(".revision-diff-panel");
  const diffSummary = (await page.textContent(".revision-diff-summary")).trim();
  assert.match(diffSummary, /Comparing Rev 1 to Rev 2/i);
  await page.locator(".revision-compare-btn").click();
  await page.waitForSelector(".md-block");

  // Verify in-page find highlights <mark> safely without HTML injection
  await page.locator(".artifact-find-input").fill("WAL");
  await page.waitForSelector("mark.find-mark");
  const markCount = await page.locator("mark.find-mark").count();
  assert.ok(markCount >= 2, `expected >=2 find marks for WAL, got ${markCount}`);
  await page.locator(".artifact-find-input").fill("");

  // Verify Command Palette Escape closes dialog and restores focus to trigger
  await page.locator("#header-palette-btn").focus();
  await page.locator("#header-palette-btn").click();
  await page.waitForSelector('.palette-modal[role="dialog"]');
  await page.keyboard.press("Escape");
  await page.waitForSelector("#command-palette", { state: "hidden" });
  assert.equal(
    await page.evaluate(() => document.activeElement?.id || ""),
    "header-palette-btn",
    "closing palette with Escape must restore focus to prior element",
  );

  // Open Command Palette via Control+k, capture screenshot, switch to Dark theme
  await page.keyboard.press("Control+k");
  await page.waitForSelector('.palette-modal[role="dialog"]');
  await auditLayoutAndTouch(page, "desktop-palette");
  await page.screenshot({ path: path.join(SHOTS_DIR, "palette-desktop.png") });

  await page.locator("#palette-input").fill("Theme: Dark");
  await page.keyboard.press("Enter");
  assert.equal(await page.evaluate(() => document.documentElement.dataset.theme), "dark");
  await page.waitForSelector("#command-palette", { state: "hidden" });
  await page.screenshot({ path: path.join(SHOTS_DIR, "inbox-desktop-dark.png") });

  // Switch back to Light theme
  await page.keyboard.press("Control+k");
  await page.locator("#palette-input").fill("Theme: Light");
  await page.keyboard.press("Enter");

  // Bulk select 2 rows and verify bulk bar, then Trash 1 thread -> Undo -> Trash -> Trash bucket purge
  await page.locator('.thread-row[data-thread-id="t-report"] .row-check-btn').click();
  await page.waitForSelector("#bulk-bar:not([hidden])");
  assert.match(await page.textContent(".bulk-count"), /1 selected/);
  await page.locator("#bulk-bar button", { hasText: "Trash" }).click();
  await page.waitForSelector(".notice-undo-btn");
  assert.match(await page.textContent("#notice-bar"), /Moved to Trash/);
  assert.equal((await page.textContent("#to-zero-counter")).trim(), "2 to zero");

  // Undo restores thread cleanly
  await page.locator(".notice-undo-btn").click();
  await page.waitForFunction(() => document.querySelector("#to-zero-counter")?.textContent?.trim() === "3 to zero");

  // Trash via thread toolbar, open Trash bucket, verify purge countdown + inline confirm
  await page.locator('.thread-row[data-thread-id="t-report"] .thread-row-main').click();
  await page.locator(".thread-trash-btn").click();
  await page.locator('#bucket-nav button[data-bucket="trash"]').click();
  await page.waitForSelector(".trash-restore-btn");
  const trashText = await page.textContent("#list-content");
  assert.match(trashText, /days until purge/i);
  await page.locator('.thread-row[data-thread-id="t-report"] .trash-delete-btn').click();
  await page.waitForSelector(".trash-confirm-purge-btn");
  await page.locator(".trash-confirm-purge-btn").click();
  await page.waitForFunction(() => !document.querySelector('.thread-row[data-thread-id="t-report"]'));

  // Settings Admin Console: approve device, create token (minted secret shown once), verify server status
  await page.locator("#nav-settings-btn").click();
  await page.waitForSelector(".settings-view");
  await page.waitForSelector(".device-approve-btn");
  await auditLayoutAndTouch(page, "desktop-settings");
  await page.locator(".device-approve-btn").first().click();
  await page.waitForFunction(() => document.querySelectorAll(".device-approve-btn").length === 0);

  await page.locator('input[name="label"]').fill("deploy-bot");
  await page.locator(".create-token-btn").click();
  await page.waitForSelector(".minted-token-panel");
  const secretText = (await page.textContent(".minted-token-secret")).trim();
  assert.ok(secretText.startsWith("pb_demo_"), "minted token panel should show secret once");
  await page.locator(".minted-copy-btn").click();
  assert.ok((await page.textContent("#settings-status-slot")).includes("147"), "server status should show paintings count");

  assert.deepEqual(consoleErrors, [], `Desktop console errors: ${consoleErrors.join("; ")}`);
  assert.deepEqual(pageErrors, [], `Desktop page errors: ${pageErrors.join("; ")}`);
  await context.close();
  return { splitMetrics, resizedW, markCount };
}

async function runIpadSuite(browser, baseUrl) {
  const context = await browser.newContext({
    viewport: { width: 1024, height: 1366 },
    hasTouch: true,
    isMobile: false,
    deviceScaleFactor: 2,
  });
  const page = await context.newPage();
  const consoleErrors = [];
  const pageErrors = [];
  page.on("console", (msg) => {
    if (msg.type() === "error") consoleErrors.push(msg.text());
  });
  page.on("pageerror", (err) => pageErrors.push(err.message));

  await page.goto(`${baseUrl}/?demo=1`, { waitUntil: "networkidle" });
  await page.waitForSelector(".thread-row");
  await page.waitForSelector(".artifact-form");
  assert.equal((await page.textContent("#to-zero-counter")).trim(), "3 to zero");
  await auditLayoutAndTouch(page, "ipad-inbox-split");

  // Verify no protocol jargon, no visible telemetry during Live state, neutral light bg
  const inboxCheck = await page.evaluate(() => {
    const bodyText = document.body.innerText;
    const syncEl = document.querySelector("#sync-status");
    const syncVisible = syncEl ? !syncEl.hidden && window.getComputedStyle(syncEl).display !== "none" : false;
    return {
      hasVia: /via:\s*(human|agent|public)/i.test(bodyText),
      hasSlug: bodyText.includes("release-v0-2-checklist"),
      hasNeedsApproval: bodyText.includes("Needs approval"),
      syncVisible,
      isSplit: document.querySelector("#workspace-pane").classList.contains("is-split"),
      bg: window.getComputedStyle(document.body).backgroundColor,
    };
  });
  assert.equal(inboxCheck.isSplit, true, "iPad Pro 1024px must render split-pane");
  assert.equal(inboxCheck.hasVia, false, "ipad-inbox must not show via: protocol jargon");
  assert.equal(inboxCheck.hasSlug, false, "ipad-inbox must not show raw thread slug");
  assert.equal(inboxCheck.hasNeedsApproval, true, "ipad-inbox should show plain Needs approval");
  assert.equal(inboxCheck.syncVisible, false, "ipad-inbox must hide #sync-status when Live");
  assert.equal(inboxCheck.bg, "rgb(255, 255, 255)", "neutral light background should be #ffffff");

  await page.screenshot({ path: path.join(SHOTS_DIR, "inbox-ipad-split.png") });

  // Fill form right inside the split preview pane and submit
  await page.locator(".choice-item", { hasText: "production" }).tap();
  await page.locator(".confirm-item").tap();
  await page.locator('button[type="submit"]', { hasText: "Submit answer" }).tap();
  await page.waitForSelector(".banner-ok:not([hidden])");

  const formCheck = await page.evaluate(() => {
    const okText = document.querySelector(".banner-ok")?.textContent?.trim() || "";
    const artStyle = window.getComputedStyle(document.querySelector(".artifact"));
    const choiceStyle = window.getComputedStyle(document.querySelector(".choice-item"));
    const msgStyle = window.getComputedStyle(document.querySelector(".message-card"));
    return {
      okText,
      artifactBorderTop: artStyle.borderTopWidth,
      choiceBorderTop: choiceStyle.borderTopWidth,
      msgBorderTop: msgStyle.borderTopWidth,
    };
  });
  assert.equal(formCheck.okText, "Response recorded.");
  assert.equal(formCheck.artifactBorderTop, "0px");
  assert.equal(formCheck.choiceBorderTop, "0px");
  assert.equal(formCheck.msgBorderTop, "0px");

  // Settle all 3 inbox threads to reach Inbox Zero watercolor in right pane
  await page.locator(".thread-commands button", { hasText: "Settle" }).tap();
  await page.waitForFunction(() => document.querySelector("#to-zero-counter")?.textContent?.trim() === "2 to zero");

  for (let remaining = 2; remaining > 0; remaining -= 1) {
    await page.locator(".row-settle-btn").first().tap();
    await page.waitForFunction(
      (expected) => document.querySelector("#to-zero-counter")?.textContent?.trim() === expected,
      `${remaining - 1} to zero`,
    );
  }

  const calmBefore = await waitForCalmDisplay(page, "ipad-inbox-zero");
  await auditLayoutAndTouch(page, "ipad-inbox-zero");

  // Cycle painting with New painting button
  await page.locator(".calm-next-btn").tap();
  await page.waitForFunction(
    (prevId) => {
      const el = document.querySelector(".calm");
      return el && (el.dataset.calmState === "Ready" || el.dataset.calmState === "Fallback") && el.dataset.paintingId !== prevId;
    },
    calmBefore.paintingId,
  );

  assert.deepEqual(consoleErrors, [], `iPad console errors: ${consoleErrors.join("; ")}`);
  assert.deepEqual(pageErrors, [], `iPad page errors: ${pageErrors.join("; ")}`);
  await context.close();
  return calmBefore;
}

async function runIphoneSuite(browser, baseUrl) {
  const context = await browser.newContext({
    viewport: { width: 390, height: 844 },
    hasTouch: true,
    isMobile: true,
    deviceScaleFactor: 2,
  });
  const page = await context.newPage();
  const consoleErrors = [];
  const pageErrors = [];
  page.on("console", (msg) => {
    if (msg.type() === "error") consoleErrors.push(msg.text());
  });
  page.on("pageerror", (err) => pageErrors.push(err.message));

  await page.goto(`${baseUrl}/?demo=1`, { waitUntil: "networkidle" });
  await page.waitForSelector(".thread-row");
  assert.equal((await page.textContent("#to-zero-counter")).trim(), "3 to zero");
  assert.equal(await page.evaluate(() => document.querySelector("#detail-pane").hidden), true, "iPhone queue must collapse to single column");
  await auditLayoutAndTouch(page, "iphone-inbox");
  await page.screenshot({ path: path.join(SHOTS_DIR, "inbox-iphone.png") });

  // Tap thread -> detail opens with Back button -> Back returns to list
  await page.locator('.thread-row[data-thread-id="t-report"] .thread-row-main').tap();
  await page.waitForSelector(".artifact-markdown");
  await auditLayoutAndTouch(page, "iphone-thread-detail");
  await page.locator(".thread-toolbar button", { hasText: "Back" }).tap();
  await page.waitForSelector(".thread-row");

  // Open mobile drawer with touch tap -> Settings responsive check -> Theme toggle
  await page.locator("#menu-btn").tap();
  await page.waitForSelector("#sidebar.is-open");
  await page.waitForTimeout(240);
  await auditLayoutAndTouch(page, "iphone-drawer");

  await page.locator("#nav-settings-btn").tap();
  await page.waitForSelector(".settings-view");
  await page.waitForSelector(".device-approve-btn");
  await auditLayoutAndTouch(page, "iphone-settings");
  await page.locator(".theme-options button", { hasText: "Dark" }).tap();
  assert.equal(await page.evaluate(() => document.documentElement.dataset.theme), "dark");
  await page.locator(".theme-options button", { hasText: "Light" }).tap();
  assert.equal(await page.evaluate(() => document.documentElement.dataset.theme), "light");

  // Return to Inbox and settle all 3 items to hit Inbox Zero on iPhone
  await page.locator("#menu-btn").tap();
  await page.waitForSelector("#sidebar.is-open");
  await page.locator('#bucket-nav button[data-bucket="inbox"]').tap();
  await page.waitForSelector(".thread-row");

  for (let remaining = 3; remaining > 0; remaining -= 1) {
    await page.locator(".row-settle-btn").first().tap();
    await page.waitForFunction(
      (expected) => document.querySelector("#to-zero-counter")?.textContent?.trim() === expected,
      `${remaining - 1} to zero`,
    );
  }

  const calmInfo = await waitForCalmDisplay(page, "iphone-inbox-zero");
  await auditLayoutAndTouch(page, "iphone-inbox-zero");

  assert.deepEqual(consoleErrors, [], `iPhone console errors: ${consoleErrors.join("; ")}`);
  assert.deepEqual(pageErrors, [], `iPhone page errors: ${pageErrors.join("; ")}`);
  await context.close();
  return calmInfo;
}

function startLiveMockServer(rootDir) {
  const EXPECTED_TOKEN = "tok-live-human";
  const calls = [];
  let formServerRev = 0;
  let formAnswers = [];
  const hunkStates = { "f0-h0": "pending", "f0-h1": "pending" };
  const galleryDecisions = { "img-1": "unreviewed" };
  const mdComments = [];
  const now = Math.floor(Date.now() / 1000);

  let threads = [
    {
      id: "thr-diff",
      slug: "live-diff",
      title: "Live diff hunk review",
      artifact_id: "art-diff",
      artifact_kind: "diff",
      record: { state: { phase: "inbox" }, approval: { pending: false, approved_by: null } },
      updated_at: now - 10,
    },
    {
      id: "thr-form",
      slug: "live-form",
      title: "Live approval form",
      artifact_id: "art-form",
      artifact_kind: "form",
      record: { state: { phase: "inbox" }, approval: { pending: true, approved_by: null } },
      updated_at: now - 20,
    },
    {
      id: "thr-gal",
      slug: "live-gallery",
      title: "Live gallery review",
      artifact_id: "art-gal",
      artifact_kind: "gallery",
      record: { state: { phase: "inbox" }, approval: { pending: false, approved_by: null } },
      updated_at: now - 30,
    },
    {
      id: "thr-md",
      slug: "live-report",
      title: "Live markdown report",
      artifact_id: "art-md",
      artifact_kind: "markdown",
      record: { state: { phase: "inbox" }, approval: { pending: false, approved_by: null } },
      updated_at: now - 40,
    },
  ];
  let trashedThreads = [];
  let pendingDevices = [
    {
      user_code: "LIVE-42",
      label: "remote-cli",
      scope: "agent",
      principal_id: "agent-remote",
      created_at: now - 60,
      expires_at: now + 540,
    },
  ];
  let tokens = [
    {
      id: "tok-live-1",
      scope: "human",
      principal_id: "owner",
      label: "browser",
      created_at: now - 3600,
      status: { status: "active" },
    },
  ];

  const json = (res, status, data) => {
    res.writeHead(status, { "Content-Type": "application/json; charset=utf-8" });
    res.end(JSON.stringify(data));
  };

  return new Promise((resolve) => {
    const server = http.createServer((req, res) => {
      const reqUrl = new URL(req.url || "/", "http://127.0.0.1");
      const pathname = decodeURIComponent(reqUrl.pathname);

      if (pathname.startsWith("/api/")) {
        if (pathname === "/api/events" && req.method === "GET") {
          const ticket = reqUrl.searchParams.get("ticket");
          calls.push({ method: "GET", pathname, ticket });
          if (ticket !== "tkt-live-1") {
            return json(res, 401, { error: "missing event ticket" });
          }
          res.writeHead(200, {
            "Content-Type": "text/event-stream",
            "Cache-Control": "no-cache",
            Connection: "keep-alive",
          });
          res.write(": connected\n\n");
          return;
        }

        if (req.headers.authorization !== `Bearer ${EXPECTED_TOKEN}`) {
          return json(res, 401, { error: "bearer token required" });
        }

        let raw = "";
        req.setEncoding("utf8");
        req.on("data", (chunk) => {
          raw += chunk;
        });
        req.on("end", () => {
          const body = raw ? JSON.parse(raw) : null;
          calls.push({ method: req.method, pathname, search: reqUrl.search, body });

          if (pathname === "/api/events/ticket" && req.method === "POST") {
            return json(res, 200, { ticket: "tkt-live-1" });
          }
          if (pathname === "/api/threads" && req.method === "GET") {
            return json(res, 200, threads);
          }
          if (pathname === "/api/trash" && req.method === "GET") {
            return json(res, 200, { threads: trashedThreads, artifacts: [] });
          }
          const trashMatch = pathname.match(/^\/api\/threads\/([^/]+)\/trash$/);
          if (trashMatch && req.method === "POST") {
            const id = trashMatch[1];
            const idx = threads.findIndex((t) => t.id === id);
            if (idx < 0) return json(res, 404, { error: "thread not found" });
            const [item] = threads.splice(idx, 1);
            const tAt = Math.floor(Date.now() / 1000);
            const pAt = tAt + 2592000;
            trashedThreads.unshift({ ...item, trashed_at: tAt, purge_at: pAt, trashed_by: "owner" });
            return json(res, 200, { ok: true, id, trashed_at: tAt, purge_at: pAt });
          }
          const restoreMatch = pathname.match(/^\/api\/threads\/([^/]+)\/restore$/);
          if (restoreMatch && req.method === "POST") {
            const id = restoreMatch[1];
            const idx = trashedThreads.findIndex((t) => t.id === id);
            if (idx < 0) return json(res, 404, { error: "trashed thread not found" });
            const [item] = trashedThreads.splice(idx, 1);
            delete item.trashed_at;
            delete item.purge_at;
            delete item.trashed_by;
            threads.unshift(item);
            return json(res, 200, { ok: true, id });
          }
          const purgeMatch = pathname.match(/^\/api\/threads\/([^/]+)$/);
          if (purgeMatch && req.method === "DELETE") {
            const id = purgeMatch[1];
            trashedThreads = trashedThreads.filter((t) => t.id !== id);
            threads = threads.filter((t) => t.id !== id);
            return json(res, 200, { ok: true, id, purged: true });
          }
          if (pathname === "/api/auth/devices" && req.method === "GET") {
            return json(res, 200, { devices: pendingDevices });
          }
          if (pathname === "/api/auth/device/approve" && req.method === "POST") {
            pendingDevices = pendingDevices.filter((d) => d.user_code !== body.user_code);
            return json(res, 200, { status: "approved", user_code: body.user_code });
          }
          if (pathname === "/api/auth/device/deny" && req.method === "POST") {
            pendingDevices = pendingDevices.filter((d) => d.user_code !== body.user_code);
            return json(res, 200, { status: "denied", user_code: body.user_code });
          }
          if (pathname === "/api/tokens" && req.method === "GET") {
            return json(res, 200, tokens);
          }
          if (pathname === "/api/tokens" && req.method === "POST") {
            const minted = {
              id: `tok-minted-${tokens.length + 1}`,
              token: "pb_live_secret_once",
              scope: body.scope,
              label: body.label,
              principal_id: body.principal_id || `${body.scope}-${body.label}`,
              created_at: Math.floor(Date.now() / 1000),
            };
            tokens.push({ ...minted, status: { status: "active" } });
            return json(res, 201, minted);
          }
          const revokeMatch = pathname.match(/^\/api\/tokens\/([^/]+)$/);
          if (revokeMatch && req.method === "DELETE") {
            const id = revokeMatch[1];
            tokens = tokens.map((t) => (t.id === id ? { ...t, status: { status: "revoked", revoked_at: now } } : t));
            return json(res, 200, { id, status: "revoked" });
          }
          if (pathname === "/api/admin/status" && req.method === "GET") {
            return json(res, 200, {
              mode: "hub",
              version: "0.3.0",
              uptime_secs: 1840,
              db_bytes: 131072,
              threads_total: threads.length,
              artifacts_total: 4,
              trash_total: trashedThreads.length,
              paintings_count: 147,
              push_enabled: true,
            });
          }
          if (pathname === "/api/artifacts/art-diff" && req.method === "GET") {
            return json(res, 200, {
              artifact: { id: "art-diff", slug: "live-diff", title: "Live diff", kind: "diff", current_rev: 2, server_rev: 0, private: true },
              revision: {
                rev: 2,
                body_text: "",
                payload: {
                  files: [
                    {
                      old_path: "src/lib.rs",
                      new_path: "src/lib.rs",
                      hunks: [
                        {
                          id: "f0-h0",
                          header: "@@ -1,2 +1,2 @@",
                          review_state: hunkStates["f0-h0"],
                          lines: [
                            { kind: "removed", text: "old_a()" },
                            { kind: "added", text: "new_a()" },
                          ],
                        },
                        {
                          id: "f0-h1",
                          header: "@@ -10,2 +10,2 @@",
                          review_state: hunkStates["f0-h1"],
                          lines: [
                            { kind: "removed", text: "old_b()" },
                            { kind: "added", text: "new_b()" },
                          ],
                        },
                      ],
                    },
                  ],
                },
              },
              hunk_reviews: {
                "f0-h0": { state: hunkStates["f0-h0"] },
                "f0-h1": { state: hunkStates["f0-h1"] },
              },
            });
          }
          if (pathname === "/api/artifacts/art-diff/revisions" && req.method === "GET") {
            return json(res, 200, { artifact_id: "art-diff", current_rev: 2, revisions: [] });
          }
          if (pathname === "/api/artifacts/art-diff/hunks/f0-h0/review" && req.method === "POST") {
            hunkStates["f0-h0"] = body.action === "accept" ? "accepted" : "rejected";
            return json(res, 200, { artifact_id: "art-diff", hunk_id: "f0-h0", state: hunkStates["f0-h0"], via: "human" });
          }
          if (pathname === "/api/artifacts/art-diff/hunks/f0-h1/review" && req.method === "POST") {
            return json(res, 403, { error: "human authority required for protected hunk" });
          }
          if (pathname === "/api/artifacts/art-form" && req.method === "GET") {
            return json(res, 200, {
              artifact: { id: "art-form", slug: "live-form", title: "Live approval form", kind: "form", current_rev: 1, server_rev: formServerRev, private: true },
              revision: {
                rev: 1,
                body_text: "",
                payload: {
                  description: "Select environment",
                  fields: [
                    { id: "env", label: "Target", type: "choice", required: true, options: ["staging", "production"] },
                    { id: "confirm", label: "Confirm", type: "confirm", required: true },
                  ],
                },
              },
            });
          }
          if (pathname === "/api/artifacts/art-form/answers" && req.method === "GET") {
            return json(res, 200, { artifact_id: "art-form", server_rev: formServerRev, answers: formAnswers });
          }
          if (pathname === "/api/artifacts/art-form/answers" && req.method === "POST") {
            if (body.expected_rev !== formServerRev) {
              return json(res, 409, { error: "stale rev", current_rev: formServerRev });
            }
            formServerRev += 1;
            const entry = {
              id: formServerRev,
              artifact_id: "art-form",
              artifact_rev: body.artifact_rev ?? 1,
              server_rev: formServerRev,
              via: "human",
              principal_id: "owner",
              answers: body.answers,
              created_at: Math.floor(Date.now() / 1000),
            };
            formAnswers.push(entry);
            return json(res, 200, entry);
          }
          if (pathname === "/api/artifacts/art-gal" && req.method === "GET") {
            return json(res, 200, {
              artifact: { id: "art-gal", slug: "live-gallery", title: "Live gallery", kind: "gallery", current_rev: 1, server_rev: 0, private: true },
              revision: {
                rev: 1,
                body_text: "",
                payload: {
                  page_size: 3,
                  items: [{ id: "img-1", title: "Frame 01", src: "", caption: "Candidate", decision: galleryDecisions["img-1"] }],
                },
              },
            });
          }
          if (pathname === "/api/artifacts/art-gal/gallery/img-1/decide" && req.method === "POST") {
            galleryDecisions["img-1"] = body.action === "pick" ? "picked" : body.action === "remove" ? "removed" : "unreviewed";
            return json(res, 200, { artifact_id: "art-gal", item_id: "img-1", decision: galleryDecisions["img-1"], via: "human" });
          }
          if (pathname === "/api/artifacts/art-md" && req.method === "GET") {
            return json(res, 200, {
              artifact: { id: "art-md", slug: "live-report", title: "Live markdown", kind: "markdown", current_rev: 2, server_rev: 0, private: true },
              revision: { rev: 2, body_text: "# Live Report\n\nUpdated metrics with WAL.", payload: {} },
            });
          }
          if (pathname === "/api/artifacts/art-md/revisions" && req.method === "GET") {
            return json(res, 200, {
              artifact_id: "art-md",
              current_rev: 2,
              revisions: [
                { rev: 1, created_at: now - 300, author: "agent", via: "agent", body_text: "# Live Report\n\nInitial metrics.", payload: {} },
                { rev: 2, created_at: now - 40, author: "agent", via: "agent", body_text: "# Live Report\n\nUpdated metrics with WAL.", payload: {} },
              ],
            });
          }
          if (pathname === "/api/artifacts/art-md/comments" && req.method === "GET") {
            return json(res, 200, { artifact_id: "art-md", comments: mdComments });
          }
          if (pathname === "/api/artifacts/art-md/comments" && req.method === "POST") {
            const added = {
              id: `c-${mdComments.length + 1}`,
              artifact_id: "art-md",
              anchor_kind: body.anchor_kind,
              anchor_target: body.anchor_target,
              body: body.body,
              author: "owner",
              via: "human",
              created_at: Math.floor(Date.now() / 1000),
            };
            mdComments.push(added);
            return json(res, 201, added);
          }
          return json(res, 404, { error: "not found" });
        });
        return;
      }

      let relPath = pathname === "/" ? "/index.html" : pathname;
      const filePath = path.resolve(rootDir, `.${relPath}`);
      if (!filePath.startsWith(rootDir)) {
        res.writeHead(403);
        res.end("Forbidden");
        return;
      }
      fs.readFile(filePath, (err, data) => {
        if (err) {
          res.writeHead(404);
          res.end("Not found");
          return;
        }
        const ext = path.extname(filePath).toLowerCase();
        res.writeHead(200, { "Content-Type": MIME[ext] || "application/octet-stream" });
        res.end(data);
      });
    });

    server.listen(0, "127.0.0.1", () => {
      const addr = server.address();
      resolve({ server, url: `http://127.0.0.1:${addr.port}`, calls, expectedToken: EXPECTED_TOKEN });
    });
  });
}

async function runLiveModeWebKitSuite(browser) {
  const { server, url, calls, expectedToken } = await startLiveMockServer(WEB_ROOT);
  const context = await browser.newContext({
    viewport: { width: 1024, height: 1366 },
    hasTouch: true,
    isMobile: false,
    deviceScaleFactor: 2,
  });
  const page = await context.newPage();
  const pageErrors = [];
  page.on("pageerror", (err) => pageErrors.push(err.message));

  try {
    // Initially unauthenticated -> AuthRequired
    await page.goto(`${url}/`, { waitUntil: "domcontentloaded" });
    await page.waitForFunction(() => document.querySelector("#sync-status")?.dataset.sync === "auth");
    const authStatus = await page.evaluate(() => ({
      visible: !document.querySelector("#sync-status")?.hidden,
      text: document.querySelector("#sync-status")?.textContent || "",
      hasAuthGate: Boolean(document.querySelector(".auth-gate")),
      calmHidden: Boolean(document.querySelector("#calm-mount")?.hidden),
    }));
    assert.equal(authStatus.visible, true);
    assert.equal(authStatus.text, "Sign in required");
    assert.equal(authStatus.hasAuthGate, true);
    assert.equal(authStatus.calmHidden, true);

    // Sign in -> live SSE connects, split-pane loads first thread immediately
    await page.locator('.auth-gate input[type="password"]').fill(expectedToken);
    await page.locator('.auth-gate button[type="submit"]').tap();
    await page.waitForFunction(() => document.querySelector("#sync-status")?.dataset.sync === "live");
    await page.waitForSelector(".artifact-diff");
    await auditLayoutAndTouch(page, "ipad-live-signin");

    // Accept hunk 0 -> persists; Reject hunk 1 -> 403 -> stays pending
    await page.locator(".diff-hunk").nth(0).locator("button", { hasText: "Accept" }).tap();
    await page.waitForFunction(() => document.querySelectorAll(".diff-hunk")[0]?.classList.contains("diff-accepted"));
    await page.locator(".diff-hunk").nth(1).locator("button", { hasText: "Reject" }).tap();
    await page.waitForSelector("#notice-bar.is-error:not([hidden])");
    assert.equal(
      await page.evaluate(() => document.querySelectorAll(".diff-hunk")[1]?.classList.contains("diff-pending")),
      true,
    );

    // Tap live form thread directly in split-pane list (no Back needed!)
    await page.locator('.thread-row[data-thread-id="thr-form"] .thread-row-main').tap();
    await page.waitForSelector(".artifact-form");
    await page.locator(".choice-item", { hasText: "production" }).tap();
    await page.locator(".confirm-item").tap();
    await page.locator('button[type="submit"]', { hasText: "Submit answer" }).tap();
    await page.waitForSelector(".banner-ok:not([hidden])");
    const metaText = (await page.textContent(".thread-meta-bar")) || "";
    assert.equal(metaText.includes("Approved"), false);

    // Tap live gallery thread -> Pick
    await page.locator('.thread-row[data-thread-id="thr-gal"] .thread-row-main').tap();
    await page.waitForSelector(".artifact-gallery");
    await page.locator(".gallery-actions button", { hasText: "Pick" }).tap();
    await page.waitForSelector(".gallery-card.is-picked");

    // Tap live markdown thread -> verify revisions loaded (Rev 2 of 2) + Compare + inline note
    await page.locator('.thread-row[data-thread-id="thr-md"] .thread-row-main').tap();
    await page.waitForSelector(".artifact-markdown");
    await page.waitForSelector(".revision-bar");
    assert.equal((await page.textContent(".revision-label")).trim(), "Rev 2 of 2");
    await page.locator(".revision-compare-btn").tap();
    await page.waitForSelector(".revision-diff-panel");
    await page.locator(".revision-compare-btn").tap();
    await page.locator(".md-comment-btn").first().tap();
    await page.locator(".md-comment-form input").first().fill("Verified live note");
    await page.locator('.md-comment-form button[type="submit"]').first().tap();
    await page.waitForFunction(() => document.body.textContent?.includes("Verified live note"));

    // Trash live markdown thread -> Undo -> Trash -> Purge in Trash bucket
    await page.locator(".thread-trash-btn").tap();
    await page.waitForSelector(".notice-undo-btn");
    await page.locator(".notice-undo-btn").tap();
    await page.waitForSelector('.thread-row[data-thread-id="thr-md"]');
    await page.locator('.thread-row[data-thread-id="thr-md"] .thread-row-main').tap();
    await page.locator(".thread-trash-btn").tap();
    await page.locator('#bucket-nav button[data-bucket="trash"]').tap();
    await page.waitForSelector('.thread-row[data-thread-id="thr-md"] .trash-delete-btn');
    await page.locator('.thread-row[data-thread-id="thr-md"] .trash-delete-btn').tap();
    await page.locator(".trash-confirm-purge-btn").tap();
    await page.waitForFunction(() => !document.querySelector('.thread-row[data-thread-id="thr-md"]'));

    // Settings Admin Console against live mock server
    await page.locator("#nav-settings-btn").tap();
    await page.waitForSelector(".device-approve-btn");
    await page.locator(".device-approve-btn").tap();
    await page.waitForFunction(() => document.querySelectorAll(".device-approve-btn").length === 0);
    await page.locator('input[name="label"]').fill("live-bot");
    await page.locator(".create-token-btn").tap();
    await page.waitForSelector(".minted-token-panel");
    assert.equal((await page.textContent(".minted-token-secret")).trim(), "pb_live_secret_once");
    await page.locator(".token-revoke-btn").first().tap();

    // Assert every v0.3 endpoint was called cleanly
    assert.ok(calls.some((c) => c.method === "POST" && c.pathname === "/api/events/ticket"));
    assert.ok(calls.some((c) => c.method === "GET" && c.pathname === "/api/events" && c.ticket === "tkt-live-1"));
    assert.ok(calls.some((c) => c.method === "GET" && c.pathname === "/api/trash"));
    assert.ok(calls.some((c) => c.method === "POST" && c.pathname === "/api/threads/thr-md/trash"));
    assert.ok(calls.some((c) => c.method === "POST" && c.pathname === "/api/threads/thr-md/restore"));
    assert.ok(calls.some((c) => c.method === "DELETE" && c.pathname === "/api/threads/thr-md" && c.search === "?now=1"));
    assert.ok(calls.some((c) => c.method === "GET" && c.pathname === "/api/artifacts/art-md/revisions"));
    assert.ok(calls.some((c) => c.method === "GET" && c.pathname === "/api/auth/devices"));
    assert.ok(calls.some((c) => c.method === "POST" && c.pathname === "/api/auth/device/approve" && c.body?.user_code === "LIVE-42"));
    assert.ok(calls.some((c) => c.method === "GET" && c.pathname === "/api/tokens"));
    assert.ok(calls.some((c) => c.method === "POST" && c.pathname === "/api/tokens" && c.body?.label === "live-bot"));
    assert.ok(calls.some((c) => c.method === "DELETE" && c.pathname === "/api/tokens/tok-live-1"));
    assert.ok(calls.some((c) => c.method === "GET" && c.pathname === "/api/admin/status"));
    assert.deepEqual(pageErrors, [], `Live WebKit page errors: ${pageErrors.join("; ")}`);
    return { ok: true, apiCalls: calls.length };
  } finally {
    await context.close();
    server.close();
  }
}

async function main() {
  fs.mkdirSync(SHOTS_DIR, { recursive: true });
  const { webkit } = await loadPlaywright();
  const { server, url } = await startStaticServer(WEB_ROOT);
  const launchOpts = { headless: true };
  if (process.env.WEBKIT_LAUNCHER) {
    launchOpts.executablePath = process.env.WEBKIT_LAUNCHER;
  }

  const browser = await webkit.launch(launchOpts);
  try {
    const version = browser.version();
    const desktopCheck = await runDesktopSuite(browser, url);
    const ipadCalm = await runIpadSuite(browser, url);
    const iphoneCalm = await runIphoneSuite(browser, url);
    const liveCheck = await runLiveModeWebKitSuite(browser);
    console.log(
      JSON.stringify(
        {
          ok: true,
          engine: "webkit",
          version,
          viewports: [
            "1440x900 (Desktop)",
            "1024x1366 (iPad Pro 12.9, hasTouch)",
            "390x844 (iPhone, hasTouch)",
          ],
          shotsDir: SHOTS_DIR,
          desktopCheck,
          ipadCalm,
          iphoneCalm,
          liveCheck,
        },
        null,
        2,
      ),
    );
  } finally {
    await browser.close();
    server.close();
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
