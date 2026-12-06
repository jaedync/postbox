// Reusable Playwright WebKit touch verification for Postbox Web PWA.
// Runs at iPad Pro 12.9 (1024x1366) and iPhone (390x844) with hasTouch: true.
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
    const selectors = "button, a[href], input[type='checkbox'], input[type='radio'], input[type='range'], input[type='text'], input[type='search']";
    const smallTargets = [];
    for (const el of document.querySelectorAll(selectors)) {
      const style = window.getComputedStyle(el);
      if (style.display === "none" || style.visibility === "hidden" || el.closest("[hidden]")) continue;
      // Inputs inside .choice-item inherit the 44px label tap surface.
      if ((el.type === "checkbox" || el.type === "radio") && el.closest(".choice-item")) continue;
      const rect = el.getBoundingClientRect();
      if (rect.width === 0 && rect.height === 0) continue;
      // Skip elements slid off-screen (closed drawer).
      if (rect.right <= 0 || rect.left >= window.innerWidth) continue;
      if (rect.height < 43.5 || rect.width < 43.5) {
        smallTargets.push({
          tag: el.tagName.toLowerCase(),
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
  // Wait for wash-in transition so screenshots capture full opacity.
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
  assert.ok(info.artWidth >= 200 && info.artHeight >= 100, `${label}: calm art dimensions too small (${info.artWidth}x${info.artHeight})`);
  return info;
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
  assert.equal((await page.textContent("#to-zero-counter")).trim(), "3 to zero");
  await auditLayoutAndTouch(page, "ipad-inbox");

  // Verify Smells 2 & 3 on inbox: no protocol jargon, no visible telemetry dot during Live state.
  const inboxCheck = await page.evaluate(() => {
    const bodyText = document.body.innerText;
    const syncEl = document.querySelector("#sync-status");
    const syncVisible = syncEl ? !syncEl.hidden && window.getComputedStyle(syncEl).display !== "none" : false;
    return {
      hasVia: /via:\s*(human|agent|public)/i.test(bodyText),
      hasRev: /\brev\s+\d+/i.test(bodyText),
      hasNeedsApproval: bodyText.includes("Needs approval"),
      syncVisible,
      bg: window.getComputedStyle(document.body).backgroundColor,
    };
  });
  assert.equal(inboxCheck.hasVia, false, "ipad-inbox must not show via: protocol jargon");
  assert.equal(inboxCheck.hasRev, false, "ipad-inbox must not show rev N counters");
  assert.equal(inboxCheck.hasNeedsApproval, true, "ipad-inbox should show plain Needs approval");
  assert.equal(inboxCheck.syncVisible, false, "ipad-inbox must hide #sync-status when Live");
  assert.equal(inboxCheck.bg, "rgb(255, 255, 255)", "neutral light background should be #ffffff");

  await page.screenshot({ path: path.join(SHOTS_DIR, "ipad-inbox.png") });

  // Open Interactive Form thread by touch tap
  await page.locator('.thread-row[data-thread-id="t-form"] .thread-row-main').tap();
  await page.waitForSelector(".artifact-form");
  await auditLayoutAndTouch(page, "ipad-thread-form");

  // Fill form and submit with human confirmation
  await page.locator(".choice-item", { hasText: "production" }).tap();
  await page.locator(".confirm-item").tap();
  await page.locator('button[type="submit"]', { hasText: "Submit answer" }).tap();
  await page.waitForSelector(".banner-ok:not([hidden])");

  // Verify Smells 2 & 5 on form thread: plain copy, no slug, no nested bordered card boxes.
  const formCheck = await page.evaluate(() => {
    const bodyText = document.body.innerText;
    const okText = document.querySelector(".banner-ok")?.textContent?.trim() || "";
    const artStyle = window.getComputedStyle(document.querySelector(".artifact"));
    const choiceStyle = window.getComputedStyle(document.querySelector(".choice-item"));
    const msgStyle = window.getComputedStyle(document.querySelector(".message-card"));
    return {
      hasVia: /via:\s*(human|agent|public)/i.test(bodyText),
      hasRev: /\brev\s+\d+/i.test(bodyText),
      hasSlug: bodyText.includes("release-v0-2-checklist"),
      okText,
      artifactBorderTop: artStyle.borderTopWidth,
      choiceBorderTop: choiceStyle.borderTopWidth,
      msgBorderTop: msgStyle.borderTopWidth,
    };
  });
  assert.equal(formCheck.hasVia, false, "ipad-thread-form must not show via: protocol jargon");
  assert.equal(formCheck.hasRev, false, "ipad-thread-form must not show rev N counters");
  assert.equal(formCheck.hasSlug, false, "ipad-thread-form must not show raw thread slug");
  assert.equal(formCheck.okText, "Response recorded.", "form submit banner should use plain copy");
  assert.equal(formCheck.artifactBorderTop, "0px", "artifact must be flat without outer card border");
  assert.equal(formCheck.choiceBorderTop, "0px", "choice-item must be flat without bordered box");
  assert.equal(formCheck.msgBorderTop, "0px", "message-card must be flat without bordered box");

  await page.screenshot({ path: path.join(SHOTS_DIR, "ipad-thread-form.png") });

  // Settle this thread, then settle remaining 2 inbox threads to reach 0 to zero
  await page.locator(".thread-commands button", { hasText: "Settle" }).tap();
  await page.waitForSelector(".thread-row");
  assert.equal((await page.textContent("#to-zero-counter")).trim(), "2 to zero");

  for (let remaining = 2; remaining > 0; remaining -= 1) {
    await page.locator(".row-settle-btn").first().tap();
    await page.waitForFunction(
      (expected) => document.querySelector("#to-zero-counter")?.textContent?.trim() === expected,
      `${remaining - 1} to zero`,
    );
  }

  const calmBefore = await waitForCalmDisplay(page, "ipad-inbox-zero");
  await auditLayoutAndTouch(page, "ipad-inbox-zero");
  await page.screenshot({ path: path.join(SHOTS_DIR, "ipad-inbox-zero.png") });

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
  await auditLayoutAndTouch(page, "iphone-inbox");
  await page.screenshot({ path: path.join(SHOTS_DIR, "iphone-inbox.png") });

  // Open mobile drawer with real touch tap
  await page.locator("#menu-btn").tap();
  await page.waitForSelector("#sidebar.is-open");
  await page.waitForTimeout(240);
  await auditLayoutAndTouch(page, "iphone-drawer");
  await page.screenshot({ path: path.join(SHOTS_DIR, "iphone-drawer.png") });

  // Navigate to Working bucket (verifies drawer closes and gallery renders cleanly)
  await page.locator('#bucket-nav button[data-bucket="working"]').tap();
  await page.waitForFunction(() => !document.querySelector("#sidebar")?.classList.contains("is-open"));
  await page.locator(".thread-row-main").first().tap();
  await page.waitForSelector(".artifact-gallery");
  await auditLayoutAndTouch(page, "iphone-gallery");

  // Open drawer, switch to Settings, verify touch targets, toggle Theme cleanly, then switch back
  await page.locator("#menu-btn").tap();
  await page.waitForSelector("#sidebar.is-open");
  await page.locator("#nav-settings-btn").tap();
  await page.waitForSelector(".settings-view");
  await auditLayoutAndTouch(page, "iphone-settings");
  assert.equal(await page.locator(".palette-options").count(), 0, "warm palette toggle must be removed");
  await page.locator(".theme-options button", { hasText: "Dark" }).tap();
  assert.equal(await page.evaluate(() => document.documentElement.dataset.theme), "dark");
  await page.locator(".theme-options button", { hasText: "Light" }).tap();
  assert.equal(await page.evaluate(() => document.documentElement.dataset.theme), "light");
  const neutralBg = await page.evaluate(() => window.getComputedStyle(document.body).backgroundColor);
  assert.equal(neutralBg, "rgb(255, 255, 255)", "neutral light palette background should be #ffffff");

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
  await page.screenshot({ path: path.join(SHOTS_DIR, "iphone-inbox-zero.png") });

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
  const threads = [
    {
      id: "thr-diff",
      slug: "live-diff",
      title: "Live diff hunk review",
      artifact_id: "art-diff",
      artifact_kind: "diff",
      record: { state: { phase: "inbox" }, approval: { pending: false, approved_by: null } },
      updated_at: Math.floor(Date.now() / 1000) - 10,
    },
    {
      id: "thr-form",
      slug: "live-form",
      title: "Live approval form",
      artifact_id: "art-form",
      artifact_kind: "form",
      record: { state: { phase: "inbox" }, approval: { pending: true, approved_by: null } },
      updated_at: Math.floor(Date.now() / 1000) - 20,
    },
    {
      id: "thr-gal",
      slug: "live-gallery",
      title: "Live gallery review",
      artifact_id: "art-gal",
      artifact_kind: "gallery",
      record: { state: { phase: "inbox" }, approval: { pending: false, approved_by: null } },
      updated_at: Math.floor(Date.now() / 1000) - 30,
    },
    {
      id: "thr-md",
      slug: "live-report",
      title: "Live markdown report",
      artifact_id: "art-md",
      artifact_kind: "markdown",
      record: { state: { phase: "inbox" }, approval: { pending: false, approved_by: null } },
      updated_at: Math.floor(Date.now() / 1000) - 40,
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
          calls.push({ method: req.method, pathname, body });

          if (pathname === "/api/events/ticket" && req.method === "POST") {
            return json(res, 200, { ticket: "tkt-live-1" });
          }
          if (pathname === "/api/threads" && req.method === "GET") {
            return json(res, 200, threads);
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
              artifact: { id: "art-md", slug: "live-report", title: "Live markdown", kind: "markdown", current_rev: 1, server_rev: 0, private: true },
              revision: { rev: 1, body_text: "# Live Report\n\nPersisted inline comments.", payload: {} },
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
    // Open live mode (no ?demo=1): initially unauthenticated -> AuthRequired ("Sign in required"), NEVER Offline!
    await page.goto(`${url}/`, { waitUntil: "domcontentloaded" });
    await page.waitForFunction(() => document.querySelector("#sync-status")?.dataset.sync === "auth");
    const authStatus = await page.evaluate(() => ({
      visible: !document.querySelector("#sync-status")?.hidden,
      text: document.querySelector("#sync-status")?.textContent || "",
      hasAuthGate: Boolean(document.querySelector(".auth-gate")),
      calmHidden: Boolean(document.querySelector("#calm-mount")?.hidden),
    }));
    assert.equal(authStatus.visible, true, "sync-status must be visible when Sign in required");
    assert.equal(authStatus.text, "Sign in required", "401 must show Sign in required, not Offline");
    assert.equal(authStatus.hasAuthGate, true, "inline auth-gate sign-in form must render on 401");
    assert.equal(authStatus.calmHidden, true, "inbox-zero calm painting must not show while signed out");

    // Sign in directly via the inline auth-gate form and confirm live SSE connects and #sync-status hides cleanly.
    await page.locator('.auth-gate input[type="password"]').fill(expectedToken);
    await page.locator('.auth-gate button[type="submit"]').tap();
    await page.waitForFunction(() => document.querySelector("#sync-status")?.dataset.sync === "live");
    const liveHidden = await page.evaluate(() => Boolean(document.querySelector("#sync-status")?.hidden));
    assert.equal(liveHidden, true, "sync-status must be hidden when Live");
    await auditLayoutAndTouch(page, "ipad-live-signin");

    // Open Inbox live diff thread (already on Inbox after inline sign-in).
    await page.waitForSelector('.thread-row[data-thread-id="thr-diff"]');
    await page.locator('.thread-row[data-thread-id="thr-diff"] .thread-row-main').tap();
    await page.waitForSelector(".artifact-diff");

    // Accept hunk 0 -> persists via POST /api/artifacts/art-diff/hunks/f0-h0/review.
    await page.locator(".diff-hunk").nth(0).locator("button", { hasText: "Accept" }).tap();
    await page.waitForFunction(() => document.querySelectorAll(".diff-hunk")[0]?.classList.contains("diff-accepted"));

    // Reject hunk 1 -> server returns 403 -> error banner shown AND hunk stays pending!
    await page.locator(".diff-hunk").nth(1).locator("button", { hasText: "Reject" }).tap();
    await page.waitForSelector("#notice-bar.is-error:not([hidden])");
    const hunk1Pending = await page.evaluate(() => document.querySelectorAll(".diff-hunk")[1]?.classList.contains("diff-pending"));
    assert.equal(hunk1Pending, true, "rejected 403 hunk review must not fake local state");

    // Open live form thread -> submit answer -> verify server_rev advances and NO fake Approved badge appears!
    await page.locator("button", { hasText: "Back" }).tap();
    await page.locator('.thread-row[data-thread-id="thr-form"] .thread-row-main').tap();
    await page.waitForSelector(".artifact-form");
    await page.locator(".choice-item", { hasText: "production" }).tap();
    await page.locator(".confirm-item").tap();
    await page.locator('button[type="submit"]', { hasText: "Submit answer" }).tap();
    await page.waitForSelector(".banner-ok:not([hidden])");
    const metaText = (await page.textContent(".thread-meta-bar")) || "";
    assert.equal(metaText.includes("Approved"), false, "form submit must never fake thread approval");
    assert.equal(metaText.includes("via: human"), false, "thread-meta-bar must not leak via: human");

    // Open live gallery thread -> tap Pick -> verify API persistence.
    await page.locator("button", { hasText: "Back" }).tap();
    await page.locator('.thread-row[data-thread-id="thr-gal"] .thread-row-main').tap();
    await page.waitForSelector(".artifact-gallery");
    await page.locator(".gallery-actions button", { hasText: "Pick" }).tap();
    await page.waitForSelector(".gallery-card.is-picked");

    // Open live markdown thread -> add inline note -> verify POST /api/artifacts/art-md/comments.
    await page.locator("button", { hasText: "Back" }).tap();
    await page.locator('.thread-row[data-thread-id="thr-md"] .thread-row-main').tap();
    await page.waitForSelector(".artifact-markdown");
    await page.locator(".md-comment-btn").first().tap();
    await page.locator(".md-comment-form input").first().fill("Verified live note");
    await page.locator('.md-comment-form button[type="submit"]').first().tap();
    await page.waitForFunction(() => document.body.textContent?.includes("Verified live note"));

    assert.ok(calls.some((c) => c.method === "POST" && c.pathname === "/api/events/ticket"));
    assert.ok(calls.some((c) => c.method === "GET" && c.pathname === "/api/events" && c.ticket === "tkt-live-1"));
    assert.ok(
      calls.some(
        (c) =>
          c.method === "POST" &&
          c.pathname === "/api/artifacts/art-diff/hunks/f0-h0/review" &&
          c.body?.action === "accept" &&
          c.body?.artifact_rev === 2,
      ),
    );
    assert.ok(
      calls.some(
        (c) =>
          c.method === "POST" &&
          c.pathname === "/api/artifacts/art-form/answers" &&
          c.body?.expected_rev === 0 &&
          c.body?.artifact_rev === 1,
      ),
    );
    assert.ok(
      calls.some(
        (c) =>
          c.method === "POST" &&
          c.pathname === "/api/artifacts/art-gal/gallery/img-1/decide" &&
          c.body?.action === "pick" &&
          c.body?.artifact_rev === 1,
      ),
    );
    assert.ok(
      calls.some(
        (c) =>
          c.method === "POST" &&
          c.pathname === "/api/artifacts/art-md/comments" &&
          c.body?.body === "Verified live note",
      ),
    );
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
    const ipadCalm = await runIpadSuite(browser, url);
    const iphoneCalm = await runIphoneSuite(browser, url);
    const liveCheck = await runLiveModeWebKitSuite(browser);
    console.log(
      JSON.stringify(
        {
          ok: true,
          engine: "webkit",
          version,
          viewports: ["1024x1366 (iPad Pro 12.9, hasTouch)", "390x844 (iPhone, hasTouch)"],
          shotsDir: SHOTS_DIR,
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
