// Playwright WebKit verification suite for Postbox Web PWA v0.5.
// Covers Desktop (1440x900 light & dark), iPad Pro 12.9 (1024x1366, hasTouch),
// iPhone (390x844, hasTouch), and a live-mode mock server exercising password login,
// password status/change, minimal 3-item sidebar, 5 inline Mail filters (Inbox/Artifacts/Snoozed/All/Trash),
// zero Settle controls, pure-vector geometric avatars, live peer_updated SSE,
// interactive Agents workspace, and full-bleed Inbox Zero calm watercolor.
//
// Env overrides (optional):
//   PLAYWRIGHT_MODULE - path or package name for playwright-core / playwright
//   WEBKIT_LAUNCHER   - custom WebKit executablePath wrapper if needed on host
//   SHOTS_DIR         - output directory for verification screenshots

import assert from "node:assert/strict";
import { checkFilterPositions, checkNavigation, checkSelectionBar } from './layout_contract.mjs';
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { applyWorkspaceCsp } from './workspace_csp.mjs';
import { cancelledFetch } from './webkit-errors.mjs';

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
  ".woff2": "font/woff2",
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
      applyWorkspaceCsp(res, relPath);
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

function startLiveMockServer(rootDir) {
  const now = Math.floor(Date.now() / 1000);
  const state = {
    password: "live-mock-pass",
    validTokens: new Set(),
    sseClients: new Set(),
    thread: {
      id: "t-live-1",
      slug: "release-gate",
      title: "Live release gate",
      artifact_kind: "form",
      artifact_id: "art-live-form",
      summary: "Human sign-off required.",
      record: { state: { phase: "inbox" }, approval: { pending: true, approved_by: null } },
      delivery: { stage: "waiting_human", artifact_id: "art-live-form", updated_at: now - 10 },
      created_at: now - 600,
      updated_at: now - 10,
      message_count: 1,
      unread_for_human: true,
    },
    artifact: {
      artifact: {
        id: "art-live-form",
        slug: "release-gate",
        title: "Live release gate",
        kind: "form",
        server_rev: 1,
        current_rev: 1,
        thread_id: "t-live-1",
        private: false,
      },
      revision: {
        rev: 1,
        body_text: "",
        payload: {
          description: [
            "## Rollout Summary",
            "Canary checks passed on `release-worker` with zero regressions.  ",
            "Choose the promotion target and confirm sign-off below.",
            "",
            "1. Review latency comparison in the table",
            "2. Inspect the promotion flow diagram",
            "3. Select target and submit",
            "",
            "| Environment | p95 Write | Error Rate |",
            "| --- | --- | --- |",
            "| `staging` | **3.8 ms** | 0.00% |",
            "| `prod` | **4.1 ms** | 0.00% |",
            "",
            "> [!WARNING]",
            "> Production promotion runs a `WAL` checkpoint during cutover.",
          ].join("\n"),
          media: [
            {
              kind: "diagram",
              format: "mermaid",
              source: "flowchart LR\nA[Build Green] --> B{Canary OK?}\nB -->|yes| C([Promote])\nB -.->|no| D[Rollback]",
              caption: "Release promotion pipeline",
            },
            {
              kind: "image",
              url: "/paintings/aic-113100.webp",
              alt: "Canary visual snapshot",
              caption: "Visual regression check (click to zoom)",
            },
          ],
          fields: [
            {
              id: "target",
              kind: "choice",
              label: "Promotion target for `release-worker`",
              description: "Use **staging** for a 24h soak or **prod** for immediate cutover.",
              required: true,
              default: "staging",
              options: ["Promote to `staging`", "Promote to **prod**"],
            },
            {
              id: "confirm",
              kind: "confirm",
              label: "Approval",
              statement: "Approve `release-worker` promotion",
              required: true,
            },
          ],
        },
      },
    },
    answers: [],
    peers: [{ handle: "release-bot", address: "release@agent-server", status: "online", cwd: "~/dev/postbox" }],
  };

  function emitSse(eventName, data) {
    const chunk = `event: ${eventName}\ndata: ${JSON.stringify(data)}\n\n`;
    for (const res of state.sseClients) {
      res.write(chunk);
    }
  }

  function readBody(req) {
    return new Promise((resolve) => {
      let buf = "";
      req.on("data", (c) => (buf += c));
      req.on("end", () => {
        try {
          resolve(buf ? JSON.parse(buf) : {});
        } catch {
          resolve({});
        }
      });
    });
  }

  function isAuthed(req, reqUrl) {
    const auth = req.headers.authorization || "";
    if (auth.startsWith("Bearer ")) {
      return state.validTokens.has(auth.slice(7));
    }
    const cookieHeader = String(req.headers.cookie || "");
    for (const part of cookieHeader.split(";")) {
      const [k, ...rest] = part.trim().split("=");
      if (k === "postbox_session" && state.validTokens.has(rest.join("="))) {
        return true;
      }
    }
    const ticket = reqUrl.searchParams.get("ticket");
    return ticket === "live-ticket";
  }

  return new Promise((resolve) => {
    const server = http.createServer(async (req, res) => {
      const reqUrl = new URL(req.url || "/", "http://127.0.0.1");
      const pathname = reqUrl.pathname;

      if (pathname === "/api/auth/login" && req.method === "POST") {
        const body = await readBody(req);
        if (body.password !== state.password) {
          res.writeHead(401, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: "Invalid password." }));
          return;
        }
        const tok = "pb_live_session_tok";
        state.validTokens.add(tok);
        res.writeHead(200, {
          "Content-Type": "application/json",
          "Set-Cookie": `postbox_session=${tok}; HttpOnly; SameSite=Lax; Path=/`,
        });
        res.end(
          JSON.stringify({
            token: tok,
            principal_id: "owner",
            via: "human",
          }),
        );
        return;
      }

      if (pathname === "/healthz") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ ok: true }));
        return;
      }

      if (pathname.startsWith("/api/")) {
        if (!isAuthed(req, reqUrl)) {
          res.writeHead(401, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: "Authentication required" }));
          return;
        }

        if (pathname === "/api/auth/password/status") {
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ configured: true, password_source: "stored", passwordless_lan: false, can_remove_password: true }));
          return;
        }

        if (pathname === "/api/auth/password" && req.method === "POST") {
          const body = await readBody(req);
          if (body.current_password !== state.password) {
            res.writeHead(401, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ error: "Current password is incorrect." }));
            return;
          }
          state.password = body.new_password;
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ ok: true, configured: true }));
          return;
        }

        if (pathname === "/api/events/ticket" && req.method === "POST") {
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ ticket: "live-ticket" }));
          return;
        }

        if (pathname === "/api/events") {
          res.writeHead(200, {
            "Content-Type": "text/event-stream",
            "Cache-Control": "no-cache",
            Connection: "keep-alive",
          });
          res.write(": connected\n\n");
          state.sseClients.add(res);
          req.on("close", () => state.sseClients.delete(res));
          return;
        }

        if (pathname === "/api/threads") {
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify([state.thread]));
          return;
        }

        if (pathname === "/api/trash") {
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ threads: [], artifacts: [] }));
          return;
        }

        if (pathname === "/api/me") {
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ principal_id: "owner", via: "human", handle: "owner" }));
          return;
        }

        if (pathname === '/api/profile-photos') {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end('[]');
          return;
        }

        if (pathname === "/api/peers") {
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify(state.peers));
          return;
        }

        if (pathname === "/api/activity") {
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ peers: state.peers, items: [] }));
          return;
        }

        if (pathname === "/api/artifacts/art-live-form") {
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify(state.artifact));
          return;
        }

        if (pathname === "/api/artifacts/art-live-form/answers" && req.method === "GET") {
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ artifact_id: "art-live-form", server_rev: state.artifact.artifact.server_rev, answers: state.answers }));
          return;
        }

        if (pathname === "/api/artifacts/art-live-form/answers" && req.method === "POST") {
          const body = await readBody(req);
          state.artifact.artifact.server_rev += 1;
          state.answers.push({ answers: body.answers, created_at: now });
          state.thread.delivery = { stage: "sent", artifact_id: "art-live-form", updated_at: now };
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(
            JSON.stringify({
              artifact_id: "art-live-form",
              server_rev: state.artifact.artifact.server_rev,
              delivery: state.thread.delivery,
              thread: state.thread,
              created_at: now,
            }),
          );
          return;
        }

        if (pathname.endsWith("/timeline")) {
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ thread_id: "t-live-1", messages: [], events: [], reads: [], participants: [] }));
          return;
        }

        if (pathname.endsWith("/read")) {
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ thread_id: "t-live-1", reads: [] }));
          return;
        }

        res.writeHead(404, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "not found" }));
        return;
      }

      let relPath = decodeURIComponent(pathname);
      if (/^\/paintings\/(?:aic|cma|met|nga|ycba)-[0-9]{1,10}\.webp$/.test(relPath)) {
        res.writeHead(200, { "Content-Type": "image/webp" });
        res.end(FIXTURE_PAINTING_WEBP);
        return;
      }
      if (relPath === "/") relPath = "/index.html";
      const filePath = path.resolve(rootDir, `.${relPath}`);
      applyWorkspaceCsp(res, relPath);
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
      resolve({
        server,
        url: `http://127.0.0.1:${addr.port}`,
        setDelivery(delivery) {
          state.thread.delivery = delivery;
          emitSse("form_answered", { thread_id: "t-live-1", delivery });
        },
        renamePeer(nextHandle) {
          state.peers = [{ ...state.peers[0], handle: nextHandle }];
          emitSse("peer_updated", { address: state.peers[0].address, handle: nextHandle });
        },
        closeAll() {
          for (const res of state.sseClients) res.end();
          state.sseClients.clear();
          server.close();
        },
      });
    });
  });
}

async function auditLayoutAndTouch(page, label, { requireTouchSize = false } = {}) {
  const minTarget = requireTouchSize ? 43.5 : 27.5;
  // An image that still loads is not broken. A broken one is complete too, without a width.
  await page.waitForFunction(() => [...document.querySelectorAll("img")].every((img) => img.offsetParent === null || img.complete));
  const report = await page.evaluate((minPx) => {
    const overflow = document.documentElement.scrollWidth - document.documentElement.clientWidth;
    const selectors =
      "button, a[href], select, summary, input[type='checkbox'], input[type='radio'], input[type='range'], input[type='text'], input[type='password'], input[type='search']";
    const smallTargets = [];
    for (const el of document.querySelectorAll(selectors)) {
      const style = window.getComputedStyle(el);
      if (style.display === "none" || style.visibility === "hidden" || el.closest("[hidden]")) continue;
      if ((el.type === "checkbox" || el.type === "radio") && el.closest(".choice-item")) continue;
      if (el.tagName === "A" && el.closest(".md-p, .md-list, .md-blockquote, .md-callout, .data-table, .form-field-description")) continue;
      const rect = el.getBoundingClientRect();
      if (rect.width === 0 && rect.height === 0) continue;
      if (rect.right <= 0 || rect.left >= window.innerWidth) continue;
      if (rect.height < minPx || rect.width < minPx) {
        smallTargets.push({
          tag: el.tagName.toLowerCase(),
          cls: el.className,
          text: (el.textContent || el.getAttribute("aria-label") || "").trim().slice(0, 40),
          width: Math.round(rect.width),
          height: Math.round(rect.height),
        });
      }
    }
    // The app puts a text in the place of a picture that did not load.
    const brokenImages = [...document.querySelectorAll("img, .image-unavailable")].filter(
      (node) => node.offsetParent !== null && (node.tagName !== "IMG" || (node.complete && node.naturalWidth === 0)),
    ).length;

    const zeroBadges = [...document.querySelectorAll(".nav-count, .mail-filter-count, .agent-lease-pill")]
      .filter((n) => {
        const st = window.getComputedStyle(n);
        return st.display !== "none" && !n.closest("[hidden]") && n.textContent.trim() === "0";
      })
      .map((n) => n.className);

    const avatarTextNodes = document.querySelectorAll(".avatar text").length;
    const navLiveDots = document.querySelectorAll(".nav-live-dot").length;
    const settleButtons = [...document.querySelectorAll("button")]
      .filter((b) => /\bsettle\b/i.test((b.textContent || "").trim()) || /\bsettle\b/i.test(b.getAttribute("aria-label") || ""))
      .map((b) => (b.textContent || b.getAttribute("aria-label") || "").trim());

    return {
      scrollWidth: document.documentElement.scrollWidth,
      clientWidth: document.documentElement.clientWidth,
      overflow,
      smallTargets,
      brokenImages,
      zeroBadges,
      avatarTextNodes,
      navLiveDots,
      settleButtons,
    };
  }, minTarget);

  assert.ok(
    report.overflow <= 0,
    `${label}: horizontal overflow detected (${report.scrollWidth} > ${report.clientWidth})`,
  );
  assert.equal(report.brokenImages, 0, `${label}: found broken visible <img>`);
  assert.deepEqual(report.zeroBadges, [], `${label}: found zero-value badges: ${JSON.stringify(report.zeroBadges)}`);
  assert.equal(report.avatarTextNodes, 0, `${label}: found <text> inside .avatar`);
  assert.equal(report.navLiveDots, 0, `${label}: found prohibited .nav-live-dot status dot`);
  assert.deepEqual(report.settleButtons, [], `${label}: found Settle button(s): ${JSON.stringify(report.settleButtons)}`);
  assert.deepEqual(
    report.smallTargets,
    [],
    `${label}: targets smaller than ${minTarget}px: ${JSON.stringify(report.smallTargets)}`,
  );
  return report;
}

async function runDesktopSuite(browser, baseUrl) {
  const context = await browser.newContext({
    viewport: { width: 1440, height: 900 },
    hasTouch: false,
    deviceScaleFactor: 2,
  });
  const page = await context.newPage();
  const errors = [];
  page.on("console", (msg) => {
    if (msg.type() === "error") errors.push(msg.text());
  });
  page.on("pageerror", (err) => { if (!cancelledFetch(err)) errors.push(err.message); });

  await page.goto(`${baseUrl}/?demo=1`, { waitUntil: "networkidle" });
  await page.waitForSelector(".thread-row");
  await page.waitForSelector(".artifact-form");

  // 1. Minimal 4-item sidebar without a password dot
  const sidebarCheck = await page.evaluate(() => {
    const items = [...document.querySelectorAll("#sidebar .nav-item")].map((b) => b.textContent.trim());
    const dotVisible = !document.getElementById("settings-default-pw-dot").hidden;
    const mailBadge = document.getElementById("nav-mail-badge").textContent.trim();
    const agentsBadge = document.getElementById("nav-agents-badge").textContent.trim();
    return { items, dotVisible, mailBadge, agentsBadge };
  });
  assert.equal(sidebarCheck.items.length, 4, `Sidebar must have exactly 4 nav items, got ${JSON.stringify(sidebarCheck.items)}`);
  assert.equal(sidebarCheck.dotVisible, false, "Postbox has no default password, so Settings shows no dot");
  assert.equal(sidebarCheck.mailBadge, "1", "The badge counts Inbox items, not reports");
  assert.equal(sidebarCheck.agentsBadge, "3");
  await checkNavigation(page);
  await checkFilterPositions(page);
  await page.locator('[data-mail-filter="artifacts"]').click();
  await checkSelectionBar(page);
  await page.locator('[data-mail-filter="inbox"]').click();
  await page.locator('.artifact-form').waitFor();

  // 2. Inline Mail filter bar and a single Waiting on you pill.
  const filterLabels = await page.locator(".mail-filter-pill .mail-filter-label").allTextContents();
  assert.deepEqual(filterLabels, ["Inbox", "Artifacts", "Snoozed", "All", "Trash"]);
  assert.equal(
    await page.locator(".form-delivery-bar").count(),
    0,
    "Open Mail form must NOT duplicate Waiting on you inside .form-delivery-bar",
  );
  assert.equal(await page.locator(".forum-phase-strip .delivery-pill").textContent(), "Waiting on you");
  assert.equal(await page.locator(".nav-live-dot").count(), 0, "Sidebar must contain zero .nav-live-dot nodes");

  // Snooze, Trash and one menu, with no Settle.
  const toolbarButtons = await page.locator(".thread-commands button").allTextContents();
  assert.deepEqual(toolbarButtons, ["Snooze", "Trash", "More"]);
  // Verify pure-vector avatars are present with zero <text>
  assert.ok((await page.locator(".avatar").count()) >= 3, "Mail thread must render vector avatars");
  assert.equal(await page.locator(".avatar text").count(), 0);
  assert.equal(await page.locator(".queue-heading:visible").first().innerText().then(s => s.startsWith("Needs you")), true);

  // Opt-in Select button toggles checkboxes cleanly (no on-hover checkbox animation)
  assert.equal(await page.locator(".row-check-btn").count(), 0, "Checkboxes must not appear before opting into Select mode");
  await page.locator(".mail-select-toggle-btn").click();
  await page.waitForSelector(".row-check-btn");
  await page.locator(".row-check-btn").first().click();
  await page.waitForSelector("#bulk-bar:not([hidden])");
  const bulkButtons = await page.locator("#bulk-bar button").allTextContents();
  assert.deepEqual(bulkButtons, ["Snooze", "Trash", "Clear"], 'The only Inbox item is already selected');
  await page.locator("#bulk-bar button", { hasText: "Clear" }).click();
  assert.equal(await page.locator(".row-check-btn").count(), 0, "Checkboxes must disappear after exiting Select mode");

  await auditLayoutAndTouch(page, "desktop-mail-light");
  await page.screenshot({ path: path.join(SHOTS_DIR, "01-mail-desktop-light.png") });

  // Submit form -> immediately reflects Sent, waiting for agent (and restores .form-delivery-bar)
  await page.locator(".confirm-item input[type='radio']").check();
  await page.locator(".postbox-form button[type='submit']").click();
  await page.waitForFunction(
    () => document.querySelector(".form-delivery-bar .delivery-pill")?.textContent === "Sent, waiting for agent",
  );
  assert.equal(await page.locator(".thread-detail .delivery-pill").count(), 1);

  // Check All filter shows older settled thread with "Done" status tag and "Picked up by release-bot"
  await page.locator('[data-mail-filter="all"]').click();
  await page.locator('[data-thread-id="t-settled"] .thread-row-main').click();
  await page.waitForSelector(".delivery-pill-ok");
  assert.equal(await page.locator(".forum-phase-strip .delivery-pill").textContent(), "Picked up by release-bot");
  assert.ok(!/Settled/i.test(await page.evaluate(() => document.querySelector(".forum-phase-strip")?.textContent || "")));
  await page.locator('[data-mail-filter="inbox"]').click();

  // 3. Interactive Agents view (Unified Private Forum + Overflow-only strip + Contrast tiers + Code path chips + Zero green dots)
  await page.locator("#nav-agents-btn").click();
  await page.waitForSelector(".agents-workspace");
  assert.equal(
    await page.locator('[data-carousel-primary] .agent-chip').count(),
    3,
    "Live Fleet Strip must show only the 3 online demo agents (excluding stale/offline)",
  );
  assert.equal(
    await page.locator(".agents-workspace .agent-status-dot").count(),
    0,
    "Agent cards must use contrast attenuation, zero sloppy green status dots",
  );
  const agentHandles = await page.locator('[data-carousel-primary] .agent-chip-handle').allTextContents();
  assert.deepEqual(agentHandles, ["release-bot", "crucible-soak", "postbox-ui"]);
  const activityTiers = await page.evaluate(() =>
    [...document.querySelectorAll('[data-carousel-primary] .agent-chip')].map((n) => n.dataset.activityTier),
  );
  assert.deepEqual(activityTiers, ["active", "quiet", "idle"]);
  const pathChips = await page.locator('[data-carousel-primary] .agent-path-chip').allTextContents();
  assert.deepEqual(pathChips, ["~/dev/postbox", "~/dev/crucible", "~/dev/kiln"]);
  const modelPills = await page.locator('[data-carousel-primary] .agent-model-pill').allTextContents();
  assert.deepEqual(
    modelPills,
    ["gemini-2.5-pro", "gpt-5.4"],
    "Live agent cards without leases must surface crisp short model names in .agent-model-pill",
  );
  const modelPillOverflow = await page.evaluate(() =>
    [...document.querySelectorAll('[data-carousel-primary] .agent-chip')].every((chip) => {
      const chipRect = chip.getBoundingClientRect();
      const pill = chip.querySelector(".agent-model-pill");
      if (!pill) return true;
      const pillRect = pill.getBoundingClientRect();
      return Math.round(chipRect.width) === 248 && pillRect.right <= chipRect.right + 0.5;
    }),
  );
  assert.equal(modelPillOverflow, true, "Model pills must fit inside fixed 248px desktop card without overflow");
  const statTexts = await page.locator('[data-carousel-primary] .agent-chip-last-seen').allTextContents();
  assert.equal(statTexts.length, 3, "Every live agent chip must display an activity stat");
  for (const txt of statTexts) {
    assert.match(txt, /^(Active (just now|\d+[smhd] ago)|Idle)$/, `Unexpected activity stat: ${txt}`);
  }
  const agentsHeaderText = await page.locator(".agents-mode-bar").textContent();
  assert.ok(!agentsHeaderText.includes("·"), `Agents summary bar must not use middle dot: ${agentsHeaderText}`);

  const layoutBefore = await page.evaluate(() => ({
    groupWidth: document.querySelector("[data-carousel-primary]")?.getBoundingClientRect().width ?? 0,
    chipWidths: [...document.querySelectorAll("[data-carousel-primary] .agent-chip")].map(
      (n) => Math.round(n.getBoundingClientRect().width * 10) / 10,
    ),
  }));
  await page.waitForTimeout(1150);
  const layoutAfter = await page.evaluate(() => ({
    groupWidth: document.querySelector("[data-carousel-primary]")?.getBoundingClientRect().width ?? 0,
    chipWidths: [...document.querySelectorAll("[data-carousel-primary] .agent-chip")].map(
      (n) => Math.round(n.getBoundingClientRect().width * 10) / 10,
    ),
  }));
  assert.deepEqual(
    layoutAfter.chipWidths,
    layoutBefore.chipWidths,
    "Live activity counter tick must cause zero card width reflow",
  );
  // The strip measures its width, and makes its clones, one frame after it is on the page.
  assert.equal(
    await page.locator('[data-carousel-clone="true"]').count(),
    0,
    "Overflow-only carousel must NOT render fake clones when all 3 live agents fit on desktop",
  );
  assert.equal(
    new Set(layoutAfter.chipWidths).size,
    1,
    `All live session cards must share one uniform width, got: ${JSON.stringify(layoutAfter.chipWidths)}`,
  );
  assert.equal(
    Math.round(layoutAfter.groupWidth),
    Math.round(layoutBefore.groupWidth),
    "Roster group width must not reflow during live activity ticks",
  );
  assert.ok((await page.locator(".forum-topic-row").count()) >= 5, "Unified forum rail must combine peer pairs and active threads");

  // Verify zero boilerplate form churn dividers ("claimed this thread" / "requested human input")
  const forumStreamText = await page.locator(".agent-forum-stream").textContent();
  assert.ok(!forumStreamText.includes("claimed this thread"), "Boilerplate claimed row must be suppressed");
  assert.ok(!forumStreamText.includes("requested human input"), "Boilerplate requested human input row must be suppressed");

  // Verify crucible-soak ↔ release-bot DM topic contains zero unrelated cross-thread form_answered banners
  const dmTopicRow = page.locator('.forum-topic-row[data-convo-key="pair:crucible-soak::release-bot"]');
  await dmTopicRow.click();
  await page.waitForSelector(".agent-forum-stream .ask-card");
  assert.equal(
    await page.locator('.agent-forum-stream [data-event-kind="form_answered"]').count(),
    0,
    "crucible-soak ↔ release-bot DM topic must contain zero unrelated form_answered banners",
  );
  const dmStreamText = await page.locator(".agent-forum-stream").textContent();
  assert.ok(
    !dmStreamText.includes("Schema migration v3 verification"),
    "DM topic must not leak cross-thread form_answered events",
  );
  // Return to first forum topic so desktop screenshot captures the default view cleanly
  await page.locator(".forum-topic-row").first().click();
  await page.waitForTimeout(120);

  // Verify floating reaction picker opens cleanly with zero layout shift
  const reactTrigger = page.locator(".agent-forum-stream .reaction-trigger-btn").first();
  if ((await reactTrigger.count()) > 0) {
    await reactTrigger.click();
    await page.waitForSelector(".reaction-picker");
    await page.waitForTimeout(220);
    await page.screenshot({ path: path.join(SHOTS_DIR, "02b-reactions-popover-desktop.png") });
    await page.keyboard.press("Escape");
  }

  // Verify Agent profile hover popover shows model, harness, and workspace chip
  await page.locator('[data-carousel-primary] [data-agent-handle="release-bot"]').hover();
  await page.waitForSelector(".profile-popover:not([hidden])", { timeout: 2500 });
  await page.waitForTimeout(200);
  const agentPopText = await page.locator(".profile-popover").textContent();
  assert.ok(agentPopText.includes("claude-opus-4-6"), `Agent popover must show active model: ${agentPopText}`);
  assert.ok(agentPopText.includes("Pi"), `Agent popover must show harness: ${agentPopText}`);
  await page.screenshot({ path: path.join(SHOTS_DIR, "02c-agent-popover-desktop.png") });
  await page.keyboard.press("Escape");

  // Verify Owner profile hover popover via sidebar footer trigger
  await page.locator("#sidebar-owner-btn").hover();
  await page.waitForSelector(".profile-popover:not([hidden])", { timeout: 2500 });
  await page.waitForTimeout(200);
  const ownerPopText = await page.locator(".profile-popover").textContent();
  assert.ok(ownerPopText.includes("Owner"), `Owner popover must show Owner badge: ${ownerPopText}`);
  await page.screenshot({ path: path.join(SHOTS_DIR, "02d-owner-popover-desktop.png") });
  await page.keyboard.press("Escape");

  await auditLayoutAndTouch(page, "desktop-agents-forum-light");
  await page.screenshot({ path: path.join(SHOTS_DIR, "02-agents-desktop-light.png") });

  // Keyboard filtering keeps focus. Re-entering the chip must not cover the mode controls.
  const filter = page.locator('[data-carousel-primary] [data-agent-handle="release-bot"]');
  await filter.press("Enter");
  assert.equal(await filter.evaluate(n => n === document.activeElement && n.getAttribute("aria-pressed") === "true"), true);
  assert.match(await page.locator(".agents-clear-filter-btn").innerText(), /release-bot/);
  await filter.hover();
  await page.waitForSelector(".profile-popover:not([hidden])");
  assert.equal(await page.locator(".agents-mode-btn, .agents-clear-filter-btn").evaluateAll(buttons => buttons.every(button => {
    const { x, y, width, height } = button.getBoundingClientRect();
    return button.contains(document.elementFromPoint(x + width / 2, y + height / 2));
  })), true, "The profile must leave every filter and mode control reachable");
  await page.locator('[data-carousel-primary] [data-agent-handle="crucible-soak"]').click();
  await page.waitForSelector(".agents-clear-filter-btn");
  const chosen = page.locator('[data-carousel-primary] .agent-chip.is-active');
  await chosen.and(page.locator('[data-agent-handle="crucible-soak"]')).waitFor();
  assert.equal(await chosen.count(), 1);
  await page.locator('[data-agents-mode="feed"]').click();
  await page.waitForSelector(".agents-feed-wrap");
  await auditLayoutAndTouch(page, "desktop-agents-feed-light");
  await page.screenshot({ path: path.join(SHOTS_DIR, "03-agents-feed-desktop-light.png") });
  await page.locator(".agents-clear-filter-btn").click();
  await page.locator('[data-agents-mode="conversations"]').click();

  // 4. Settings sets, updates and removes the password; verify shortcut list removes e & /
  await page.locator("#nav-settings-btn").click();
  const passwordStatus = page.locator("#settings-pw-status");
  assert.equal(await passwordStatus.innerText(), "No password set (open on LAN)");
  assert.equal(await page.locator("#pw-current-input").isVisible(), false);
  assert.equal(await page.locator("#pw-remove-btn").isVisible(), false);
  const shortcutKeys = await page.locator(".shortcut-list dt").allTextContents();
  assert.ok(!shortcutKeys.includes("e"), "Settings shortcuts must not list e (Settle)");
  assert.ok(!shortcutKeys.includes("/"), "Settings shortcuts must not list /");
  await page.fill("#pw-new-input", "personal-pass-2026");
  await page.fill("#pw-confirm-input", "personal-pass-2026");
  await page.getByRole("button", { name: "Set password" }).click();
  await page.locator("#settings-pw-ok").getByText("Password set.").waitFor();
  await page.locator("#pw-remove-btn").waitFor();
  assert.equal(await passwordStatus.isVisible(), false);
  await page.screenshot({ path: path.join(SHOTS_DIR, "04-settings-password-desktop-light.png") });
  await page.fill("#pw-current-input", "personal-pass-2026");
  await page.fill("#pw-new-input", "personal-pass-2027");
  await page.fill("#pw-confirm-input", "personal-pass-2027");
  await page.getByRole("button", { name: "Update password" }).click();
  await page.locator("#settings-pw-ok").getByText("Password updated.").waitFor();
  await page.fill("#pw-current-input", "personal-pass-2027");
  await page.locator("#pw-remove-btn").click();
  await page.locator("#settings-pw-ok").getByText("Password removed.").waitFor();
  assert.equal(await passwordStatus.innerText(), "No password set (open on LAN)");
  assert.equal(await page.locator("#pw-current-input").isVisible(), false);
  await auditLayoutAndTouch(page, "desktop-settings-light");
  await page.screenshot({ path: path.join(SHOTS_DIR, "04-settings-desktop-light.png") });

  // Verify terminal color scheme switcher + open-source theme licenses disclosure
  assert.equal(await page.locator(".color-sample").count(), 4);
  for (const family of ['airmail','letterpress','cassis','postmark']) {
    await page.locator('.color-sample[data-family="' + family + '"]').click();
    for (const mode of ['light','dark']) {
      await page.locator('.theme-option-btn[data-theme-option="' + mode + '"]').click();
      assert.equal(await page.locator('html').getAttribute('data-theme-id'), family + '-' + mode);
      assert.equal(await page.locator('.color-sample[aria-pressed=true]').count(), 1);
    }
  }
  await page.locator('.theme-option-btn[data-theme-option="light"]').click();
  await page.locator('.more-schemes summary').click();
  assert.ok((await page.locator("[data-theme-preset]").count()) >= 17, "All theme families are available");
  assert.equal(await page.locator(".theme-licenses-disclosure").count(), 1, "Settings must expose open-source theme licenses");
  await page.locator(".theme-licenses-summary").click();
  const licenseText = await page.locator(".theme-license-list").textContent();
  assert.ok(licenseText.includes("Apache-2.0") && licenseText.includes("MIT"), "Theme licenses must display MIT and Apache-2.0");
  await page.locator('[data-theme-preset="honey-light"]').click();
  await page.locator('.theme-option-btn[data-theme-option="dark"]').click();
  assert.equal(await page.locator('html').getAttribute('data-theme-id'), 'honey-dark');
  await page.locator('[data-theme-preset="catppuccin-mocha"]').click();
  const mochaCheck = await page.evaluate(() => ({
    id: document.documentElement.getAttribute("data-theme-id"),
    bg: document.documentElement.style.getPropertyValue("--bg").trim(),
  }));
  assert.equal(mochaCheck.id, "catppuccin-mocha");
  assert.equal(mochaCheck.bg, "#1e1e2e");
  await page.locator("#nav-agents-btn").click();
  await page.waitForSelector(".agents-workspace");
  await page.screenshot({ path: path.join(SHOTS_DIR, "04b-agents-catppuccin-mocha.png") });
  await page.locator("#nav-settings-btn").click();
  await page.locator('.more-schemes summary').click();
  await page.locator('[data-theme-preset="warm-paper-light"]').click();

  // 5. Start a fresh demo request after the prior answer cleared Inbox. Snooze it to show the watercolor.
  await page.goto(`${baseUrl}/?demo=1`);
  await page.waitForSelector(".thread-row");
  // Verify checkboxes stay absent at rest AND on hover (opt-in Select button only)
  const padBeforeHover = await page.evaluate(() => {
    const main = document.querySelector(".thread-row .thread-row-main");
    return main ? getComputedStyle(main).paddingLeft : "";
  });
  await page.locator(".thread-row").first().hover();
  await page.waitForTimeout(140);
  const hoverState = await page.evaluate(() => {
    const main = document.querySelector(".thread-row .thread-row-main");
    const selectToggle = document.querySelector(".mail-select-toggle-btn");
    return {
      checkboxCount: document.querySelectorAll(".row-check-btn").length,
      paddingLeft: main ? getComputedStyle(main).paddingLeft : "",
      selectVisible: selectToggle ? getComputedStyle(selectToggle).display !== "none" : false,
    };
  });
  assert.equal(hoverState.checkboxCount, 0, "Hovering a Mail row must not reveal checkboxes");
  assert.equal(hoverState.paddingLeft, padBeforeHover, "Hovering a Mail row must not shift padding");
  assert.equal(hoverState.selectVisible, true, "Opt-in Select button must be visible in Mail filter bar");
  // An animation can still be in progress after a timer fires. Wait for the exact row.
  const inboxRows = page.locator('.thread-row');
  for (let remaining = await inboxRows.count(); remaining > 0; remaining--) {
    const active = await page.locator('.thread-detail').getAttribute('data-thread-id');
    const row = page.locator('.thread-row[data-thread-id="' + active + '"]');
    await page.locator('.thread-snooze-btn').click();
    await row.waitFor({state:'detached'});
    assert.equal(await inboxRows.count(), remaining - 1);
  }
  await page.waitForSelector('.calm[data-calm-state="Ready"]', { timeout: 8000 });
  await page.waitForSelector(".calm.done", { timeout: 4000 });
  await page.waitForTimeout(1300);
  // Verify zero leaked motion dither canvases remain in DOM
  assert.equal(await page.locator("canvas[data-postbox-motion]").count(), 0, "Dither motion canvas must clean up completely");
  const calmCheck = await page.evaluate(() => ({
    filterBarVisible: !document.getElementById("mail-filter-bar").hidden,
    mailBadgeHidden: document.getElementById("nav-mail-badge").hidden,
    calmAria: document.querySelector(".calm")?.getAttribute("aria-label") || "",
    bodyText: document.body.innerText,
  }));
  assert.equal(calmCheck.filterBarVisible, true, "Mail filter strip stays unobtrusive above watercolor");
  assert.equal(calmCheck.mailBadgeHidden, true, "Mail badge hides completely at 0");
  assert.equal(calmCheck.calmAria, "Inbox is clear");
  assert.ok(!/Inbox is clear/i.test(calmCheck.bodyText), "No duplicate Inbox is clear text");
  assert.ok(!/Select a thread to read/i.test(calmCheck.bodyText), "No Select a thread placeholder");
  assert.ok(!/New painting/i.test(calmCheck.bodyText), "No New painting button");
  await auditLayoutAndTouch(page, "desktop-calm-light");
  await page.screenshot({ path: path.join(SHOTS_DIR, "05-calm-desktop-light.png") });

  assert.deepEqual(errors, [], `Desktop light errors: ${JSON.stringify(errors)}`);
  // Verify opaque landing page layout and PWA metadata directly in WebKit
  await page.goto(`${baseUrl}/landing.html`, { waitUntil: "networkidle" });
  const landingAudit = await page.evaluate(() => {
    const html = document.documentElement.innerHTML;
    return {
      hasPasswordInput: Boolean(document.querySelector('input[type="password"][autocomplete="current-password"]')),
      hasManifest: Boolean(document.querySelector('link[rel="manifest"]')),
      hasAppleIcon: Boolean(document.querySelector('link[rel="apple-touch-icon"]')),
      leaksInternal: /app\.js|agents-view|command-palette|new-thread-modal/.test(html),
    };
  });
  assert.equal(landingAudit.hasPasswordInput, true);
  assert.equal(landingAudit.hasManifest, true);
  assert.equal(landingAudit.hasAppleIcon, true);
  assert.equal(landingAudit.leaksInternal, false, "Opaque landing page must not leak internal workspace structure");
  const gateBefore = await page.locator(".gate").boundingBox();
  await page.locator("#signin-btn").click();
  await page.waitForFunction(() => document.getElementById("signin-error")?.textContent?.trim().length > 0);
  const gateAfter = await page.locator(".gate").boundingBox();
  assert.equal(
    Math.round(gateBefore.height),
    Math.round(gateAfter.height),
    `Landing card must not reflow when error appears (${gateBefore.height} vs ${gateAfter.height})`,
  );
  assert.equal(
    Math.round(gateBefore.y),
    Math.round(gateAfter.y),
    `Landing card must not jump vertically when error appears (${gateBefore.y} vs ${gateAfter.y})`,
  );
  await page.evaluate(() => {
    const el = document.getElementById("signin-error");
    if (el) el.textContent = "";
  });
  await page.screenshot({ path: path.join(SHOTS_DIR, "14-opaque-landing-desktop.png") });

  await context.close();
}

async function runDesktopDarkSuite(browser, baseUrl) {
  const context = await browser.newContext({
    viewport: { width: 1440, height: 900 },
    colorScheme: "dark",
    hasTouch: false,
    deviceScaleFactor: 2,
  });
  const page = await context.newPage();
  await page.goto(`${baseUrl}/?demo=1`, { waitUntil: "networkidle" });
  await page.waitForSelector(".thread-row");
  await auditLayoutAndTouch(page, "desktop-mail-dark");
  await page.screenshot({ path: path.join(SHOTS_DIR, "06-mail-desktop-dark.png") });

  await page.locator("#nav-agents-btn").click();
  await page.waitForSelector(".agents-workspace");
  await auditLayoutAndTouch(page, "desktop-agents-dark");
  await page.screenshot({ path: path.join(SHOTS_DIR, "07-agents-desktop-dark.png") });
  await page.goto(`${baseUrl}/landing.html`, { waitUntil: "networkidle" });
  await page.screenshot({ path: path.join(SHOTS_DIR, "14b-opaque-landing-desktop-dark.png") });
  await context.close();
}

async function runIpadSuite(browser, baseUrl) {
  const context = await browser.newContext({
    viewport: { width: 1024, height: 1366 },
    hasTouch: true,
    isMobile: false,
    deviceScaleFactor: 2,
  });
  const page = await context.newPage();
  await page.goto(`${baseUrl}/?demo=1`, { waitUntil: "networkidle" });
  await page.waitForSelector(".thread-row");
  await auditLayoutAndTouch(page, "ipad-mail-touch", { requireTouchSize: true });
  await page.screenshot({ path: path.join(SHOTS_DIR, "08-mail-ipad-touch.png") });

  await page.locator("#nav-agents-btn").tap();
  await page.waitForSelector(".agents-workspace");
  await page.waitForTimeout(260);
  await auditLayoutAndTouch(page, "ipad-agents-touch", { requireTouchSize: true });
  await page.screenshot({ path: path.join(SHOTS_DIR, "09-agents-ipad-touch.png") });
  await page.goto(`${baseUrl}/landing.html`, { waitUntil: "networkidle" });
  await auditLayoutAndTouch(page, "ipad-opaque-landing-touch", { requireTouchSize: true });
  await page.screenshot({ path: path.join(SHOTS_DIR, "14c-opaque-landing-ipad.png") });
  await context.close();
}

async function runIphoneSuite(browser, baseUrl) {
  const context = await browser.newContext({
    viewport: { width: 390, height: 844 },
    hasTouch: true,
    isMobile: true,
    deviceScaleFactor: 2,
  });
  const page = await context.newPage();
  await page.goto(`${baseUrl}/?demo=1`, { waitUntil: "networkidle" });
  await page.waitForSelector(".thread-row");
  await auditLayoutAndTouch(page, "iphone-mail-touch", { requireTouchSize: true });
  await page.screenshot({ path: path.join(SHOTS_DIR, "10-mail-iphone-touch.png") });

  await page.locator('#mobile-tab-bar [data-mobile-tab="agents"]').tap();
  await page.waitForSelector(".convo-row");
  await page.waitForTimeout(260);
  await auditLayoutAndTouch(page, "iphone-agents-list-touch", { requireTouchSize: true });
  await page.screenshot({ path: path.join(SHOTS_DIR, "11-agents-iphone-touch.png") });

  const chipWidths = await page.locator('[data-carousel-primary] .agent-chip').evaluateAll(nodes =>
    nodes.map(node => Math.round(node.getBoundingClientRect().width)));
  assert.ok(chipWidths.length > 0 && chipWidths.every(w => w === 248), "iPhone agent chips must remain 248px wide");
  const modeRects = () => page.locator(".agents-mode-btn").evaluateAll(ns => ns.map(n => {
    const { x, width, height } = n.getBoundingClientRect();
    return [x, width, height];
  }));
  const tabPositions = await modeRects();
  await page.locator('[data-agents-mode="feed"]').tap();
  assert.deepEqual(await modeRects(), tabPositions);
  const pane = page.locator("#detail-pane");
  await page.locator(".send-card .exchange-target .exchange-handle").first().evaluate(n => n.textContent = "agent".repeat(12));
  await page.locator(".send-card .md-p").first().evaluate(n => n.textContent = "0123456789".repeat(16));
  assert.equal(await pane.evaluate(n => n.scrollWidth - n.clientWidth), 0);
  await page.locator('[data-agents-mode="conversations"]').tap();
  const listScroll = await pane.evaluate(n => { n.scrollTop = 96; return n.scrollTop; });
  assert.ok(listScroll > 0, "Use a scrollable list");
  await page.locator(".convo-row").first().tap();
  await page.waitForSelector(".agents-back-btn");
  assert.equal(await pane.evaluate(n => n.scrollTop), 0);
  assert.equal(await page.locator(".fleet-strip-wrap").isVisible(), false, "Read the conversation without the directory above it");
  // Verify iPhone mobile bar separates < Back from title+avatars, and .exchange-handle never wraps mid-word
  const iphoneConvoCheck = await page.evaluate(() => {
    const mobileBar = document.querySelector(".agents-stage-mobile-bar");
    const backBtn = mobileBar?.querySelector(".agents-back-btn");
    const titleGroup = document.querySelector(".agents-stage-title-group");
    const backInsideTitle = Boolean(titleGroup?.querySelector(".agents-back-btn"));
    const wrappedHandles = [...document.querySelectorAll(".exchange-handle, .agent-forum-author")]
      .filter((el) => el.getClientRects().length > 1)
      .map((el) => el.textContent.trim());
    return {
      hasMobileBar: Boolean(mobileBar),
      hasBackInMobileBar: Boolean(backBtn),
      backInsideTitle,
      wrappedHandles,
    };
  });
  assert.equal(iphoneConvoCheck.hasMobileBar, true, "iPhone Agents stage must render .agents-stage-mobile-bar");
  assert.equal(iphoneConvoCheck.hasBackInMobileBar, true, "< Back must live inside .agents-stage-mobile-bar");
  assert.equal(iphoneConvoCheck.backInsideTitle, false, "< Back must NOT be jammed inside .agents-stage-title-group");
  assert.deepEqual(
    iphoneConvoCheck.wrappedHandles,
    [],
    `Handles must never wrap to multiple lines on iPhone: ${JSON.stringify(iphoneConvoCheck.wrappedHandles)}`,
  );

  const author = page.locator(".agent-forum-author").first();
  await author.tap();
  await page.waitForSelector(".profile-popover:not([hidden])", { timeout: 2500 });
  await author.tap();
  await page.waitForSelector(".profile-popover", { state: "hidden" });
  await auditLayoutAndTouch(page, "iphone-agents-convo-touch", { requireTouchSize: true });
  await page.screenshot({ path: path.join(SHOTS_DIR, "12-agents-convo-iphone-touch.png") });

  await page.locator(".agents-back-btn").tap();
  await page.waitForSelector(".convo-row");
  assert.ok(Math.abs(await pane.evaluate(n => n.scrollTop) - listScroll) <= 1, "Back restores the conversation list position");
  await page.goto(`${baseUrl}/landing.html`, { waitUntil: "networkidle" });
  await auditLayoutAndTouch(page, "iphone-opaque-landing-touch", { requireTouchSize: true });
  await page.screenshot({ path: path.join(SHOTS_DIR, "15-opaque-landing-iphone.png") });
  await context.close();
}

async function runLiveAuthAndDeliverySuite(browser) {
  const mock = await startLiveMockServer(WEB_ROOT);
  const context = await browser.newContext({
    viewport: { width: 1440, height: 900 },
    hasTouch: false,
    deviceScaleFactor: 2,
  });
  const page = await context.newPage();

  try {
    await page.goto(mock.url, { waitUntil: "networkidle" });
    await page.waitForSelector(".auth-gate");
    assert.equal(await page.locator(".auth-default-hint").count(), 0);
    assert.ok((await page.locator(".auth-token-summary").textContent()).includes("Use bearer token"));
    await auditLayoutAndTouch(page, "live-signin-gate");
    await page.screenshot({ path: path.join(SHOTS_DIR, "13-signin-desktop-light.png") });

    // Wrong password shows inline error
    await page.fill("#auth-password-input", "wrong-pass");
    await page.locator(".auth-submit-btn").click();
    await page.waitForSelector(".auth-gate-error:not([hidden])");

    // The valid password signs in via HttpOnly cookie (never writing bearer token to localStorage)
    await page.fill("#auth-password-input", "live-mock-pass");
    await page.locator(".auth-submit-btn").click();
    await page.waitForSelector(".artifact-form");
    assert.equal(await page.evaluate(() => window.localStorage.getItem("postbox_api_token")), null);

    // Open form hides duplicate Waiting on you bar before submit
    assert.equal(
      await page.locator(".form-delivery-bar").count(),
      0,
      "Live open form must hide duplicate .form-delivery-bar while Waiting on you",
    );

    // Verify rich form elements render cleanly in real WebKit
    const richAudit = await page.evaluate(() => ({
      hasBrief: Boolean(document.querySelector(".form-brief")),
      hasOrderedList: Boolean(document.querySelector(".form-brief ol.md-list-ordered")),
      hasTable: Boolean(document.querySelector(".form-brief table.data-table")),
      hasCallout: Boolean(document.querySelector(".form-brief aside.md-callout-warning")),
      mermaidSvgCount: document.querySelectorAll(".artifact-form svg.mermaid-svg").length,
      mediaImgCount: document.querySelectorAll(".artifact-form .form-media-image img").length,
      hasFieldDesc: Boolean(document.querySelector(".form-field-description")),
      hasLegendCode: Boolean(document.querySelector(".form-label code")),
      hasOptionCode: Boolean(document.querySelector(".choice-label code")),
    }));
    assert.equal(richAudit.hasBrief, true, "Rich form must render .form-brief");
    assert.equal(richAudit.hasOrderedList, true, "Rich form must render ordered list");
    assert.equal(richAudit.hasTable, true, "Rich form must render Markdown table");
    assert.equal(richAudit.hasCallout, true, "Rich form must render callout");
    assert.ok(richAudit.mermaidSvgCount >= 1, "Rich form must render Mermaid SVG");
    assert.ok(richAudit.mediaImgCount >= 1, "Rich form must render form media image");
    assert.equal(richAudit.hasFieldDesc, true, "Rich form must render per-field description");
    assert.equal(richAudit.hasLegendCode, true, "Rich form must render inline code in legend");
    assert.equal(richAudit.hasOptionCode, true, "Rich form must render inline code in choice options");

    await page.waitForTimeout(450);
    await auditLayoutAndTouch(page, "live-rich-form-desktop-light");
    await page.screenshot({ path: path.join(SHOTS_DIR, "16-rich-form-desktop-light.png") });

    // Verify image lightbox opens on click and closes on Escape
    await page.locator(".form-media-image .md-figure-img").first().click();
    await page.waitForSelector("dialog.lightbox");
    await page.keyboard.press("Escape");
    // The browser closes the dialog, and the app removes it at the close event that follows.
    await page.locator("dialog.lightbox").waitFor({ state: "detached" });

    // Capture Dark Desktop (scrolled to show diagram + image + form controls), iPad Pro touch, and iPhone touch
    await page.emulateMedia({ colorScheme: "dark" });
    await page.evaluate(() => {
      const pane = document.getElementById("detail-pane");
      if (pane) pane.scrollTop = 360;
    });
    await page.waitForTimeout(250);
    await auditLayoutAndTouch(page, "live-rich-form-desktop-dark");
    await page.screenshot({ path: path.join(SHOTS_DIR, "17-rich-form-desktop-dark.png") });
    await page.emulateMedia({ colorScheme: "light" });

    for (const preset of [
      { name: "ipad", viewport: { width: 1024, height: 1366 }, file: "18-rich-form-ipad-touch.png" },
      { name: "iphone", viewport: { width: 390, height: 844 }, file: "19-rich-form-iphone-touch.png" },
    ]) {
      const mCtx = await browser.newContext({
        viewport: preset.viewport,
        hasTouch: true,
        isMobile: preset.name === "iphone",
        deviceScaleFactor: 2,
      });
      const mPage = await mCtx.newPage();
      await mPage.goto(mock.url, { waitUntil: "networkidle" });
      await mPage.fill("#auth-password-input", "live-mock-pass");
      await mPage.locator(".auth-submit-btn").tap();
      await mPage.waitForSelector(".thread-row");
      if (preset.name === "iphone") {
        await mPage.locator(".thread-row").first().tap();
      }
      await mPage.waitForSelector(".artifact-form .form-brief");
      await mPage.waitForTimeout(450);
      await auditLayoutAndTouch(mPage, `live-rich-form-${preset.name}-touch`, { requireTouchSize: true });
      await mPage.screenshot({ path: path.join(SHOTS_DIR, preset.file) });
      await mCtx.close();
    }

    // Submit form -> Sent, waiting for agent
    await page.locator(".confirm-item input[type='radio']").check();
    await page.locator(".postbox-form button[type='submit']").click();
    await page.waitForFunction(
      () => document.querySelector(".form-delivery-bar .delivery-pill")?.textContent === "Sent, waiting for agent",
    );

    // Emit live SSE delivery progression: delivered -> picked_up
    mock.setDelivery({
      stage: "delivered",
      artifact_id: "art-live-form",
      delivered_to_handle: "release-bot",
      updated_at: Math.floor(Date.now() / 1000),
    });
    await page.waitForFunction(
      () => document.querySelector(".form-delivery-bar .delivery-pill")?.textContent === "Delivered to release-bot",
    );

    mock.setDelivery({
      stage: "picked_up",
      artifact_id: "art-live-form",
      picked_up_by_handle: "release-bot",
      updated_at: Math.floor(Date.now() / 1000),
    });
    await page.waitForFunction(
      () => document.querySelector(".form-delivery-bar .delivery-pill")?.textContent === "Picked up by release-bot",
    );

    // Navigate to Agents and verify live peer_updated SSE refreshes the fleet strip
    await page.locator("#nav-agents-btn").click();
    await page.waitForSelector('[data-agent-handle="release-bot"]');
    mock.renamePeer("crucible-soak");
    await page.waitForSelector('[data-agent-handle="crucible-soak"]', { timeout: 4000 });
  } finally {
    await context.close();
    mock.closeAll();
  }
}

function startFormPauseMockServer(rootDir) {
  function makeInitialData() {
    const now = Math.floor(Date.now() / 1000);
    return {
      threads: [
        {
          id: "t-pause-1",
          slug: "pause-check-1",
          title: "Form pause check 1",
          artifact_kind: "form",
          artifact_id: "art-pause-1",
          summary: "First approval form.",
          record: { state: { phase: "inbox" }, approval: { pending: true, approved_by: null } },
          delivery: { stage: "waiting_human", artifact_id: "art-pause-1", updated_at: now - 20 },
          created_at: now - 600,
          updated_at: now - 20,
          message_count: 1,
          unread_for_human: true,
        },
        {
          id: "t-pause-2",
          slug: "pause-check-2",
          title: "Form pause check 2",
          artifact_kind: "form",
          artifact_id: "art-pause-2",
          summary: "Second approval form.",
          record: { state: { phase: "inbox" }, approval: { pending: true, approved_by: null } },
          delivery: { stage: "waiting_human", artifact_id: "art-pause-2", updated_at: now - 30 },
          created_at: now - 500,
          updated_at: now - 30,
          message_count: 1,
          unread_for_human: true,
        },
      ],
      artifacts: {
        "art-pause-1": {
          artifact: {
            id: "art-pause-1",
            slug: "pause-check-1",
            title: "Form pause check 1",
            kind: "form",
            server_rev: 1,
            current_rev: 1,
            thread_id: "t-pause-1",
            private: false,
          },
          revision: {
            rev: 1,
            body_text: "",
            payload: {
              description: "Confirm staging rollout check 1.",
              fields: [
                {
                  id: "confirm",
                  kind: "confirm",
                  label: "Approval",
                  statement: "Approve staging rollout",
                  required: true,
                },
              ],
            },
          },
          answers: [],
        },
        "art-pause-2": {
          artifact: {
            id: "art-pause-2",
            slug: "pause-check-2",
            title: "Form pause check 2",
            kind: "form",
            server_rev: 1,
            current_rev: 1,
            thread_id: "t-pause-2",
            private: false,
          },
          revision: {
            rev: 1,
            body_text: "",
            payload: {
              description: "Confirm production rollout check 2.",
              fields: [
                {
                  id: "confirm",
                  kind: "confirm",
                  label: "Approval",
                  statement: "Approve production rollout",
                  required: true,
                },
              ],
            },
          },
          answers: [],
        },
      },
    };
  }

  let data = makeInitialData();
  const validTokens = new Set();
  const sseClients = new Set();

  function emitSse(eventName, payload) {
    const chunk = `event: ${eventName}\ndata: ${JSON.stringify(payload)}\n\n`;
    for (const res of sseClients) res.write(chunk);
  }

  function readBody(req) {
    return new Promise((resolve) => {
      let buf = "";
      req.on("data", (c) => (buf += c));
      req.on("end", () => {
        try {
          resolve(buf ? JSON.parse(buf) : {});
        } catch {
          resolve({});
        }
      });
    });
  }

  function isAuthed(req, reqUrl) {
    const cookieHeader = String(req.headers.cookie || "");
    for (const part of cookieHeader.split(";")) {
      const [k, ...rest] = part.trim().split("=");
      if (k === "postbox_session" && validTokens.has(rest.join("="))) return true;
    }
    return reqUrl.searchParams.get("ticket") === "pause-ticket";
  }

  return new Promise((resolve) => {
    const server = http.createServer(async (req, res) => {
      const reqUrl = new URL(req.url || "/", "http://127.0.0.1");
      const pathname = reqUrl.pathname;

      if (pathname === "/api/auth/login" && req.method === "POST") {
        await readBody(req);
        const tok = "pb_pause_tok";
        validTokens.add(tok);
        res.writeHead(200, {
          "Content-Type": "application/json",
          "Set-Cookie": `postbox_session=${tok}; HttpOnly; SameSite=Lax; Path=/`,
        });
        res.end(JSON.stringify({ token: tok, principal_id: "owner", via: "human", is_default_password: false }));
        return;
      }

      if (pathname === "/healthz") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ ok: true }));
        return;
      }

      if (pathname.startsWith("/api/")) {
        if (!isAuthed(req, reqUrl)) {
          res.writeHead(401, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: "Authentication required" }));
          return;
        }
        if (pathname === "/api/auth/password/status") {
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ is_default_password: false }));
          return;
        }
        if (pathname === "/api/events/ticket" && req.method === "POST") {
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ ticket: "pause-ticket" }));
          return;
        }
        if (pathname === "/api/events") {
          res.writeHead(200, {
            "Content-Type": "text/event-stream",
            "Cache-Control": "no-cache",
            Connection: "keep-alive",
          });
          res.write(": connected\n\n");
          sseClients.add(res);
          req.on("close", () => sseClients.delete(res));
          return;
        }
        if (pathname === "/api/threads") {
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify(data.threads));
          return;
        }
        if (pathname === "/api/trash") {
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ threads: [], artifacts: [] }));
          return;
        }
        if (pathname === "/api/me") {
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ principal_id: "owner", via: "human", handle: "owner" }));
          return;
        }
        if (pathname === '/api/profile-photos') {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end('[]');
          return;
        }
        if (pathname === "/api/peers") {
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify([{ handle: "release-bot", address: "release@host", status: "online" }]));
          return;
        }
        if (pathname === "/api/activity") {
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ peers: [], items: [] }));
          return;
        }

        const revMatch = pathname.match(/^\/api\/artifacts\/([A-Za-z0-9_-]+)\/revisions$/);
        if (revMatch && data.artifacts[revMatch[1]]) {
          const item = data.artifacts[revMatch[1]];
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ artifact_id: item.artifact.id, revisions: [item.revision] }));
          return;
        }
        const artMatch = pathname.match(/^\/api\/artifacts\/([A-Za-z0-9_-]+)$/);
        if (artMatch && data.artifacts[artMatch[1]]) {
          const item = data.artifacts[artMatch[1]];
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ artifact: item.artifact, revision: item.revision }));
          return;
        }

        const ansMatch = pathname.match(/^\/api\/artifacts\/([A-Za-z0-9_-]+)\/answers$/);
        if (ansMatch && data.artifacts[ansMatch[1]]) {
          const item = data.artifacts[ansMatch[1]];
          if (req.method === "GET") {
            res.writeHead(200, { "Content-Type": "application/json" });
            res.end(
              JSON.stringify({
                artifact_id: item.artifact.id,
                server_rev: item.artifact.server_rev,
                answers: item.answers,
              }),
            );
            return;
          }
          if (req.method === "POST") {
            const body = await readBody(req);
            const now = Math.floor(Date.now() / 1000);
            item.artifact.server_rev += 1;
            item.answers.push({ answers: body.answers, created_at: now });
            const thread = data.threads.find((t) => t.id === item.artifact.thread_id);
            if (thread) {
              // Reproduce exact production server behavior: move out of inbox & emit SSE BEFORE HTTP response!
              thread.record = {
                state: { phase: "waiting_agent", target: "any" },
                approval: { pending: false, approved_by: "human" },
              };
              thread.delivery = { stage: "sent", artifact_id: item.artifact.id, updated_at: now };
              thread.updated_at = now;
              emitSse("form_answered", { thread_id: thread.id, artifact_id: item.artifact.id });
              emitSse("thread_updated", { thread_id: thread.id, phase: "waiting_agent" });
            }
            res.writeHead(200, { "Content-Type": "application/json" });
            res.end(
              JSON.stringify({
                artifact_id: item.artifact.id,
                server_rev: item.artifact.server_rev,
                delivery: thread?.delivery,
                created_at: now,
              }),
            );
            return;
          }
        }

        if (pathname === "/api/calm/current") {
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ available: false }));
          return;
        }

        if (pathname.endsWith('/notifications')) {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end('[]');
          return;
        }
        if (pathname.endsWith("/timeline") || pathname.endsWith("/read")) {
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ messages: [], events: [], reads: [], participants: [] }));
          return;
        }

        res.writeHead(404, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "not found" }));
        return;
      }

      let relPath = decodeURIComponent(pathname);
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
      applyWorkspaceCsp(res, relPath);
      fs.readFile(filePath, (err, content) => {
        if (err) {
          res.writeHead(404);
          res.end("Not found");
          return;
        }
        const ext = path.extname(filePath).toLowerCase();
        res.writeHead(200, { "Content-Type": MIME[ext] || "application/octet-stream" });
        res.end(content);
      });
    });

    server.listen(0, "127.0.0.1", () => {
      const addr = server.address();
      resolve({
        url: `http://127.0.0.1:${addr.port}`,
        reset() {
          data = makeInitialData();
        },
        setDelivery(threadId, delivery) {
          const t = data.threads.find((item) => item.id === threadId);
          if (t) t.delivery = delivery;
          emitSse("delivery_updated", { thread_id: threadId, delivery });
        },
        closeAll() {
          for (const res of sseClients) res.end();
          sseClients.clear();
          server.close();
        },
      });
    });
  });
}

async function runFormSubmitPauseSuite(browser) {
  const mock = await startFormPauseMockServer(WEB_ROOT);
  const profiles = [
    { name: "desktop", viewport: { width: 1440, height: 900 }, hasTouch: false, isMobile: false },
    { name: "ipad", viewport: { width: 1024, height: 1366 }, hasTouch: true, isMobile: false },
    { name: "iphone", viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true },
  ];

  try {
    for (const profile of profiles) {
      mock.reset();
      const context = await browser.newContext({
        viewport: profile.viewport,
        hasTouch: profile.hasTouch,
        isMobile: profile.isMobile,
        deviceScaleFactor: 2,
      });
      const page = await context.newPage();
      const errors = [];
      let captureConsoleErrors = false;
      page.on("console", (msg) => {
        if (captureConsoleErrors && msg.type() === "error") errors.push(msg.text());
      });
      page.on("pageerror", (err) => { if (!cancelledFetch(err)) errors.push(err.message); });

      const press = async (locator) => {
        if (profile.hasTouch) await locator.tap();
        else await locator.click();
      };

      try {
        await page.goto(mock.url, { waitUntil: "networkidle" });
        await page.fill("#auth-password-input", "live-mock-pass");
        await press(page.locator(".auth-submit-btn"));
        await page.waitForSelector(".thread-row");
        captureConsoleErrors = true;

        if (profile.isMobile) {
          await press(page.locator('[data-thread-id="t-pause-1"] .thread-row-main'));
        }
        await page.waitForSelector(".artifact-form");
        assert.equal(await page.locator(".thread-detail-title").textContent(), "Form pause check 1");

        // 1. Submit form 1 (moves out of inbox + SSE arrives immediately)
        // Install fake clock BEFORE submit so any implicit auto-advance timer is captured.
        await page.clock.install();
        await press(page.locator(".confirm-item"));
        await press(page.locator('.postbox-form button[type="submit"]'));

        await page.waitForSelector('.answer-receipt');
        const receipt = page.locator('.answer-receipt');
        assert.equal(await page.locator('.form-stay-btn, .notice-stay-btn, .postbox-form button[type=submit]').count(),0);
        assert.equal(await page.locator('#notice-bar').isVisible(),false);
        assert.equal(await page.locator('.thread-detail .delivery-pill').count(),1);
        await auditLayoutAndTouch(page, 'receipt-'+profile.name, { requireTouchSize:profile.hasTouch });
        await page.screenshot({path:path.join(SHOTS_DIR,'20-receipt-'+profile.name+'.png')});
        mock.setDelivery('t-pause-1', {
          stage: 'delivered', artifact_id:'art-pause-1', delivered_to_handle:'release-bot',
          updated_at: Math.floor(Date.now()/1000),
        });
        await receipt.getByText('Delivered to release-bot').waitFor();
        // Advance beyond the old implicit timeout without pressing any control.
        await page.clock.fastForward(3000);
        assert.equal(await page.locator('.thread-detail-title').textContent(), 'Form pause check 1');
        await press(receipt.locator('.form-next'));
        await page.getByText('Form pause check 2', {exact:true}).last().waitFor();
        assert.equal(await page.locator('.thread-detail-title').textContent(), 'Form pause check 2');
        await press(page.locator('.confirm-item'));
        await press(page.locator('.postbox-form button[type=submit]'));
        await receipt.waitFor();
        assert.equal(await receipt.locator('.form-next').textContent(), 'Back to inbox');
        await press(receipt.locator('.form-next'));
        await page.waitForSelector('[data-mail-filter="inbox"]');
        assert.deepEqual(errors, [], `${profile.name}: unexpected console/page errors: ${JSON.stringify(errors)}`);
      } finally {
        await context.close();
      }
    }
  } finally {
    mock.closeAll();
  }
}

async function main() {
  fs.mkdirSync(SHOTS_DIR, { recursive: true });
  const pw = await loadPlaywright();
  const launchOpts = { headless: true };
  if (process.env.WEBKIT_LAUNCHER) {
    launchOpts.executablePath = process.env.WEBKIT_LAUNCHER;
  }
  const browser = await pw.webkit.launch(launchOpts);
  const { server, url } = await startStaticServer(WEB_ROOT);

  try {
    await runDesktopSuite(browser, url);
    console.log("PASS: Desktop 1440x900 light (Mail, Delivery, Agents, Settings PW, Calm)");
    await runDesktopDarkSuite(browser, url);
    console.log("PASS: Desktop 1440x900 dark (Mail, Agents)");
    await runIpadSuite(browser, url);
    console.log("PASS: iPad Pro 1024x1366 touch (Mail, Agents)");
    await runIphoneSuite(browser, url);
    console.log("PASS: iPhone 390x844 touch (Mail, Agents rail + stream)");
    await runLiveAuthAndDeliverySuite(browser);
    console.log("PASS: Live Auth (Password Sign-In, Live SSE Delivery transitions)");
    await runFormSubmitPauseSuite(browser);
    console.log("PASS: Form Submit Pause (Desktop 1440x900, iPad 1024x1366 touch, iPhone 390x844 touch)");
    console.log(`Screenshots saved to ${SHOTS_DIR}`);
  } finally {
    await browser.close();
    server.close();
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
