// Supplemental WebKit workflow gate. Uses the same synthetic HTTP/SSE server as ux_stability_gate.
// PLAYWRIGHT_MODULE=... WEBKIT_LAUNCHER=... node web/test/touch_gate.mjs [output-directory]
// TOUCH_WEB_ROOT can point at another checkout's web directory for a baseline run.
import { MAIL_NAV } from './layout_contract.mjs';
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { loadPlaywright, startUxMockServer } from "./ux_stability_gate.mjs";
import { TOUCH_COAST_MS } from "../src/tap-guard.js";
import { cancelledFetch } from './webkit-errors.mjs';

const webRoot = process.env.TOUCH_WEB_ROOT || fileURLToPath(new URL("../", import.meta.url));
const bytes = 70 * 1024;
const nPeers = 25;

function reportBody() {
  const columns = Array.from({ length: 16 }, (_, i) => `Batch ${i + 1}`);
  const row = (cells) => `| ${cells.join(" | ")} |\n`;
  let body = "## Handoff summary\n\nCompare the last batch with the counts from the first run.\n\n";
  body += row(columns) + row(columns.map(() => "---"));
  body += row(columns.map((_, i) => (i === 15 ? "checkpoint" : `R${i + 1}A00004982`)));
  body += `\nRecord: \`${"revision".repeat(14)}\`.\n\n`;
  body += `\`\`\`\n${columns.join("     ")}\n\`\`\`\n\n`;
  const final = "\n\n## Final checkpoint\n\nAll batches match.";
  const block = "The export included records from the start of the window to the end of the shift. The receiving team compared the row counts with the previous run and recorded the result.\n\n";
  body += block.repeat(180) + "## Middle checkpoint\n\n";
  body += block.repeat(Math.ceil(bytes / block.length));
  return body.slice(0, bytes - final.length) + final;
}

export function makeTouchData() {
  const now = Math.floor(Date.now() / 1000);
  const peers = Array.from({ length: nPeers }, (_, i) => ({
    handle: `reviewer-${i + 1}`, status: "online", last_activity_at: now - 60 - i, last_seen_at: now - i,
  }));
  peers[3].handle = 'reviewer-' + 'long'.repeat(12);
  // A live session label shows in the agent card beside the permanent handle.
  peers[0].label = "export-audit-tab";
  const artifacts = {};
  const timelines = {};
  const threads = Array.from({ length: 32 }, (_, i) => {
    const id = `review-${i}`;
    const title = i === 0 ? "Export audit: verify the handoff" : `Run ${i}: compare the export totals`;
    const summary = i === 1 ? `Index: ${"Archive".repeat(16)}` : "Check the totals from both shifts before sending the report to the next reviewer.";
    const owner = peers[i % nPeers].handle;
    const participants = peers.slice(0, i === 0 ? 6 : 1).map(({ handle }) => ({ handle, via: "agent" }));
    const messages = Array.from({ length: i === 0 ? 18 : 1 }, (_, j) => ({
      id: `post-${j}`, author_handle: i === 0 && (j === 1 || j === 2) ? peers[j].handle : owner, via: "agent", body: `Run ${j}: ${summary} ${summary} ${summary}`, created_at: now - 800 + j, reactions: [],
    }));
    timelines[id] = { messages, participants, events: [], reads: [] };
    // Keep a long mixed Inbox for the anchor checks: two review requests,
    // followed by plain messages. Snoozed and trashed reports stay linked.
    const linked = i < 2 || i >= nPeers;
    if (linked) artifacts[id] = {
      artifact: { id, title, thread_id: id, kind: "markdown", current_rev: 1, server_rev: 1 },
      revision: { rev: 1, body_text: i === 0 ? reportBody() : summary },
    };
    return {
      id, title, summary, owner_handle: owner, participants, updated_at: now - 100 - i * 60,
      ...(linked && { artifact_id: id, artifact_kind: 'markdown' }), message_count: messages.length,
      record: { state: { phase: i < nPeers ? "inbox" : "snoozed" }, approval: { pending: i < 2 } },
    };
  });
  const trashedThreads = threads.splice(-2).map((t) => ({ ...t, trashed_at: now, purge_at: now + 86400 }));
  return { threads, trashedThreads, artifacts, timelines, peers, activity: [] };
}

// Check hit testing before Playwright can auto-scroll to a hidden target.
function visibleAtCenter(node) {
  const r = node.getBoundingClientRect();
  return node.contains(document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2));
}

// Composite the foreground with its rendered opacity before applying WCAG relative luminance.
function contrast([foreground, surface]) {
  const style = getComputedStyle(document.querySelector(foreground));
  const rgb = (value) => value.match(/[\d.]+/g).slice(0, 3).map(Number);
  const bg = rgb(getComputedStyle(document.querySelector(surface)).backgroundColor);
  const alpha = Number(style.opacity);
  const fg = rgb(style.color).map((v, i) => alpha * v + (1 - alpha) * bg[i]);
  function luminance(color) {
    const [r, g, b] = color.map((v) => v / 255).map((v) => v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4);
    return 0.2126 * r + 0.7152 * g + 0.0722 * b;
  }
  const [a, b] = [luminance(fg), luminance(bg)];
  return (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05);
}

function listMetrics() {
  const list = document.querySelector("#list-content");
  const pane = list.getBoundingClientRect();
  const rows = [...list.querySelectorAll(".thread-row")].map((n) => n.getBoundingClientRect());
  const tabs = document.querySelector(".mail-filter-tabs");
  return {
    visibleRows: rows.filter((r) => r.top >= pane.top && r.bottom <= pane.bottom).length,
    firstHeight: rows[0].height,
    overflow: list.scrollWidth - list.clientWidth,
    filterOverflow: tabs.scrollWidth - tabs.clientWidth,
    minFilterWidth: Math.min(...[...tabs.children].map((n) => n.getBoundingClientRect().width)),
  };
}

function detailMetrics() {
  const pane = document.querySelector("#detail-pane");
  const table = pane.querySelector(".table-scroll");
  const avatar = document.querySelector(".menu-people [data-profile-handle]").getBoundingClientRect();
  const field = pane.querySelector(".artifact-find-input");
  const buttons = [...pane.querySelectorAll("button, input, a.forum-jump-link")].filter((node) => node.getClientRects().length);
  const profiles = [...pane.querySelectorAll(".forum-post .avatar, .forum-author, .forum-composer .avatar")];
  const targets = profiles.map((el) => el.closest("[data-profile-handle]")?.getBoundingClientRect());
  return {
    smallTargets: [...new Set(buttons.concat(profiles.map((el) => el.closest("[data-profile-handle]"))).filter((node) => node && Math.min(node.offsetWidth, node.offsetHeight) < 44).map((node) => `${node.className} ${node.offsetWidth}x${node.offsetHeight}`))],
    postProfiles: targets.length,
    minPostTarget: Math.min(...targets.map((r) => r ? Math.min(r.width, r.height) : 0)),
    pageOverflow: document.documentElement.scrollWidth - innerWidth,
    paneOverflow: pane.scrollWidth - pane.clientWidth,
    tableOverflow: table.scrollWidth - table.clientWidth,
    participantTarget: Math.min(avatar.width, avatar.height),
    minButtonSize: Math.min(...buttons.map((node) => Math.min(node.offsetWidth, node.offsetHeight))),
    inputSize: parseFloat(getComputedStyle(field).fontSize),
  };
}

async function run(browser, profile, out) {
  const data = makeTouchData();
  const mock = await startUxMockServer(webRoot, data);
  const { name, minRows, ...options } = profile;
  const page = await browser.newPage({ ...options, serviceWorkers: "block" });
  page.setDefaultTimeout(10000);
  const metric = { name, viewport: options.viewport, failures: [], errors: [] };
  const check = (condition, label) => { if (!condition) metric.failures.push(label); };
  const press = async (selector) => {
    const element = page.locator(selector).first();
    if (options.hasTouch) await element.tap();
    else await element.click();
  };
  const shot = async (label) => {
    if (out) await page.screenshot({ path: path.join(out, `${name}-${label}.png`), scale: "css" });
  };
  const scrollToRow = async (row) => {
    // Do not race the app's scroll-vs-tap guard after an intentional scroll.
    await row.evaluate((el) => {
      window.lastScrollAt = performance.now();
      el.scrollIntoView({ block: "center" });
    });
    await page.waitForFunction((ms) => performance.now() - window.lastScrollAt > ms, TOUCH_COAST_MS);
  };
  page.on("pageerror", (err) => { if (!cancelledFetch(err)) metric.errors.push(err.message); });
  page.on("response", (r) => { if (r.status() >= 400) metric.errors.push(`${r.status()} ${new URL(r.url()).pathname}`); });
  // The page reports its own errors. This browser blocks the service worker, so the check of the push state fails each time.
  await page.route("**/api/client-errors", (route) => {
    const { area, step, message } = route.request().postDataJSON();
    if (area !== "push" || step !== "worker") metric.errors.push([area, step, message].join(" "));
    return route.fulfill({ status: 204 });
  });
  const narrow = options.viewport.width < 1024;
  const phone = options.viewport.width < 768;
  const openSearch = () => press(phone ? '[data-mobile-tab="search"]' : "#header-search-btn");
  const nav = async (dest) => {
    if (narrow && !phone) await press("#menu-btn");
    await press(phone ? `[data-mobile-tab="${dest}"]` : dest === "mail" ? MAIL_NAV : `#nav-${dest}-btn`);
  };
  try {
    await page.addInitScript(() => {
      window.touchStarts = 0;
      addEventListener("touchstart", () => window.touchStarts++, { passive: true });
    });
    await page.goto(mock.url, { waitUntil: "networkidle" });
    await page.waitForSelector('[data-sync="live"]', { state: "attached" });
    await page.waitForSelector('.thread-row[data-thread-id="review-0"]');
    await page.evaluate(() => document.fonts.ready);
    await page.locator("#list-content").evaluate((el) => {
      el.addEventListener("scroll", () => { window.lastScrollAt = performance.now(); });
    });
    metric.list = await page.evaluate(listMetrics);
    assert.deepEqual(await page.locator('.queue-heading:visible > span:first-child').allTextContents(), ['Needs you', 'Messages']);
    assert.equal(await page.locator('#nav-mail-badge').textContent(), String(nPeers));
    metric.list.titleContrast = await page.evaluate(contrast, narrow
      ? [".thread-row .thread-title", ".main-column"]
      : [".thread-row.is-selected .thread-title", ".thread-row.is-selected > .thread-row-top-wrap"]);
    check(metric.list.titleContrast >= 4.5, "Selected title lacks contrast");
    check(metric.list.visibleRows >= minRows, "Too few complete Mail rows");
    check(!metric.list.overflow, "Mail list overflow");
    check(!metric.list.filterOverflow, "Mail filter clipping");
    await shot("mail");
    for (const [filter, count] of [["snoozed", 5], ["all", 30], ["trash", 2], ["inbox", nPeers]]) {
      await press(`[data-mail-filter="${filter}"]`);
      assert.equal(await page.locator(".thread-row").count(), count);
    }
    if (narrow) await press(".thread-row-main");
    await page.waitForSelector(".artifact-markdown .data-table");
    await press(".thread-more-btn");
    // The menu grows to its full size when it opens.
    await page.locator(".menu-people").evaluate((el) => Promise.all(el.closest(".menu").getAnimations().map((a) => a.finished)));
    metric.detail = await page.evaluate(detailMetrics);
    await page.keyboard.press("Escape");
    if (!options.hasTouch) {
      const trigger = page.locator(".forum-post .reaction-trigger-btn").first();
      await trigger.focus();
      // On fine pointers the icon fades in from zero opacity on focus.
      const focused = await trigger.evaluate(async (button) => {
        await Promise.all(button.getAnimations().map((animation) => animation.finished));
        return document.activeElement === button;
      });
      check(focused, "Add reaction lost focus");
    }
    metric.detail.reactionContrast = await page.evaluate(contrast, [".forum-post .reaction-trigger-btn", "#detail-pane"]);
    check(metric.detail.reactionContrast >= 3, "Add reaction icon lacks contrast");
    check(!metric.detail.pageOverflow && !metric.detail.paneOverflow, "Document overflow outside the table");
    check(metric.detail.tableOverflow > 0, "Table does not scroll independently");
    if (options.hasTouch) {
      check(metric.detail.minButtonSize >= 44 && metric.detail.participantTarget >= 44, "Small document targets");
      check(metric.detail.postProfiles === 37 && metric.detail.minPostTarget >= 44, "Small post profile targets");
      check(metric.detail.inputSize >= 16, "Small document input text");
    }
    await shot("report");
    if (!options.hasTouch) {
      const table = page.locator(".table-scroll");
      await table.focus();
      metric.detail.tableFocusable = await table.evaluate((el) => document.activeElement === el);
      check(metric.detail.tableFocusable, "Table not reachable from the keyboard");
      if (metric.detail.tableFocusable) {
        await page.keyboard.press("ArrowRight");
        await page.waitForFunction(() => document.querySelector(".table-scroll").scrollLeft > 0);
      }
    }
    await press(".thread-more-btn");
    await press(".menu-people [data-profile-handle]");
    await page.waitForSelector(".profile-popover:not([hidden])");
    await page.keyboard.press("Escape");
    await press(".artifact-find-input");
    await page.locator(".artifact-find-input").fill("checkpoint");
    const status = page.locator(".find-status");
    const mark = page.locator("mark.is-current");
    const next = page.locator(".find-nav-btn").last();
    metric.find = [];
    // WebKit sends the click some time after the tap.
    const found = (text) => status.filter({ hasText: text }).waitFor();
    for (let i = 1; i <= 3; i++) {
      await found(`${i} of 3`);
      const result = {
        nextVisible: await next.evaluate(visibleAtCenter),
        markVisible: await mark.evaluate(visibleAtCenter),
        tableLeft: await page.locator(".table-scroll").evaluate((el) => el.scrollLeft),
        paneLeft: await page.locator("#detail-pane").evaluate((el) => el.scrollLeft),
      };
      metric.find.push(result);
      check(result.nextVisible && result.markVisible && !result.paneLeft, `Find ${i} lost the match or navigation`);
      if (i === 1) {
        check(result.tableLeft > 0, "Find did not reveal the last column");
        metric.detail.edgeGap = await mark.evaluate((node) => {
          const table = node.closest(".table-scroll");
          return table.getBoundingClientRect().right - node.getBoundingClientRect().right;
        });
        check(metric.detail.edgeGap >= 7.5, "Last column match is against the scroll edge");
      }
      if (i !== 2) await shot(`find-${i}`);
      await press(".find-nav-btn:last-child");
    }
    await found("1 of 3");
    await press(".find-nav-btn");
    await found("3 of 3");
    if (!options.hasTouch) {
      await next.press("Enter");
      metric.detail.keyboardNext = await status.textContent();
      check(metric.detail.keyboardNext === "1 of 3", "Mail intercepted Enter on Next");
    }
    // A sticky Find bar must not obscure the keyboard target when scrolling backwards.
    const field = page.locator(".artifact-find-input");
    await field.fill("");
    await field.fill("checkpoint");
    await field.press("Enter");
    for (let i = 0; i < 32; i++) await page.keyboard.press("Tab");
    const focus = { notes: 0, hidden: 0 };
    for (let i = 0; i < 30; i++) {
      await page.keyboard.press("Shift+Tab");
      const note = page.locator(".md-comment-btn:focus");
      if (await note.count()) {
        focus.notes++;
        if (!await note.evaluate(visibleAtCenter)) focus.hidden++;
      }
    }
    metric.detail.reverseTab = focus;
    check(focus.notes > 20 && !focus.hidden, "Find obscured a focused Note");
    await press(".forum-post .avatar");
    await page.waitForSelector('.profile-popover[aria-label="reviewer-1 profile"]');
    metric.detail.sessionLabel = await page.locator('.profile-popover[aria-label="reviewer-1 profile"]').evaluate((card) => {
      const row = [...card.querySelectorAll("dt")].find((dt) => dt.textContent === "Session");
      const value = row?.nextElementSibling;
      if (!value) return null;
      const box = value.getBoundingClientRect();
      return { text: value.textContent, fits: box.right <= card.getBoundingClientRect().right + 0.5 && box.width > 0 };
    });
    check(metric.detail.sessionLabel?.text === "export-audit-tab" && metric.detail.sessionLabel.fits, "Agent card lacks the session label");
    await press(".forum-post .forum-author");
    await press(".forum-composer .avatar");
    await page.waitForSelector('.profile-popover[aria-label="owner profile"]');
    await shot("profile");
    if (narrow) await press("#mobile-back-btn");

    // A second tap is not a new visit. Leaving and returning is.
    await openSearch();
    const search = page.locator(".search-form input");
    await search.fill("Draft");
    await openSearch();
    const retained = await search.inputValue() === "Draft";
    check(retained, "Reselecting Search erased the draft");
    await search.fill("Run");
    await press(".search-form button");
    await page.waitForSelector(".search-hit");
    metric.search = await page.evaluate(() => {
      const pane = document.querySelector("#detail-pane");
      const input = pane.querySelector(".search-form input");
      return { overflow: pane.scrollWidth - pane.clientWidth, inputSize: parseFloat(getComputedStyle(input).fontSize) };
    });
    metric.search.draftRetained = retained;
    check(!metric.search.overflow, "Search results overflow");
    if (options.hasTouch) check(metric.search.inputSize >= 16, "Small search text");
    await shot("search");
    await press('.search-hit:has-text("Run 24:")');
    await page.waitForSelector('.thread-detail[data-thread-id="review-24"]');
    if (narrow) {
      await press("#mobile-back-btn");
      await page.waitForSelector(".search-hit");
      await nav("mail");
    }
    const hitRow = narrow ? '.thread-row[data-thread-id="review-24"]' : '.thread-row.is-selected[data-thread-id="review-24"]';
    metric.search.selectionVisible = await page.locator(hitRow).evaluate(visibleAtCenter);
    check(metric.search.selectionVisible, "Search opened a thread with its Mail selection off screen");
    await press(".mail-select-toggle-btn");
    metric.search.canSelect = await page.locator(".row-check-btn").first().isVisible();
    check(metric.search.canSelect, "Select stopped working after Search");
    if (metric.search.canSelect) {
      await scrollToRow(page.locator(hitRow));
      await press(hitRow + " .row-check-btn");
      await press('#bulk-bar button:text("Clear")');
    }
    await openSearch();
    check(await search.inputValue() === "Run" && await page.locator(".search-hit").count() > 0, "Search lost the completed query");
    await search.fill("Draft");
    metric.search.staleHits = await page.locator(".search-hit").count();
    check(metric.search.staleHits === 0, "Stale results on returning to Search");

    // Type below the fold, then send a real SSE batch. Fleet highlights must not scroll the page.
    await nav("agents");
    await page.waitForSelector(`.agent-chip[data-agent-handle="reviewer-${nPeers}"]`);
    await shot("agents");
    await press(".agent-chip");
    await press(".agents-clear-filter-btn");
    // A wide view already shows the first topic. Do not click it before starting a draft.
    if (narrow) await press('.forum-topic-row[data-thread-id="review-0"]');
    await page.waitForSelector('.agent-forum-entry[data-message-id="post-17"]');
    const roster = page.locator('.topic-roster > summary');
    assert.match(await roster.innerText(), /3 of 3 online/);
    const spacing = await roster.locator('.contributor-stack .avatar').evaluateAll(nodes => {
      const rects = nodes.map(n => n.getBoundingClientRect());
      return rects.slice(1).map((r, i) => r.left - rects[i].right);
    });
    check(spacing.length === 2 && spacing.every(px => px >= 1), 'Contributor portraits cover one another');
    await press('.topic-roster > summary');
    metric.topic = await page.locator(".agent-forum-participants [data-profile-handle]").evaluateAll((nodes) => {
      const rects = nodes.map((el) => el.getBoundingClientRect());
      return {
        count: nodes.length,
        clipped: nodes.filter(node => {
          const tile = node.querySelector('.avatar').getBoundingClientRect();
          const edge = node.parentElement.getBoundingClientRect().bottom;
          return tile.top < edge && tile.bottom > edge;
        }).length,
        minSize: Math.min(...rects.map((r) => Math.min(r.width, r.height))),
        // Rows touch, and a scroll position can add a fraction of a pixel.
        overlap: rects.some((r, i) => i && r.top < rects[i - 1].bottom - 0.5 && r.left < rects[i - 1].right - 0.5),
      };
    });
    check(metric.topic.clipped === 0, 'The roster ends through a portrait');
    check(await page.locator('.topic-presence').evaluateAll(badges=>badges.every(b=>b.getBoundingClientRect().height <= 20)),
      'A long handle must not force the presence label onto another line');
    check(metric.topic.count === 6 && metric.topic.minSize >= 43.5 && !metric.topic.overlap, "Topic participants overlap or are too small");
    if (options.hasTouch) {
      const pill = await page.locator(".agent-forum-participant-pill").first().boundingBox();
      check(pill.height >= 44 && pill.width >= 44, "Small forum participant target");
    }
    const focused = page.locator('.agent-forum-participant-pill').first();
    await focused.focus();
    data.peers[0].forum_listening = true;
    data.peers[0].address = 'reviewer-1@desk';
    mock.emitSse('peer_updated', {handle:'reviewer-1'});
    await focused.getByText('Listening', {exact:true}).waitFor();
    check(await focused.evaluate(el=>el===document.activeElement), 'Presence change lost participant focus');
    await press('.topic-roster > summary');
    const input = page.locator(".agent-forum-input");
    await press(".agent-forum-input");
    await input.fill("Count checked");
    const initial = await input.evaluate((el) => {
      window.originalInput = el;
      return document.querySelector("#detail-pane").scrollTop;
    });
    const history = page.locator('.agent-forum-stream');
    // A short tail of an older post can fit above the first complete post.
    const firstPhoto = history.locator('.agent-forum-gutter button').first();
    await firstPhoto.focus();
    await firstPhoto.evaluate(node => {
      const stream = node.closest('.agent-forum-stream');
      const row = node.closest('article');
      stream.scrollTop += row.getBoundingClientRect().bottom - stream.getBoundingClientRect().top - 12;
    });
    await page.waitForFunction(() => {
      const button = document.querySelector('.agent-forum-gutter button');
      const photo = button.querySelector('.avatar').getBoundingClientRect();
      const edge = button.closest('.agent-forum-stream').getBoundingClientRect().top;
      return photo.top >= edge || photo.bottom <= edge || getComputedStyle(button).opacity === '0'
        || getComputedStyle(button.querySelector('.avatar')).opacity === '0';
    }, null, { timeout: 2000 });
    await history.evaluate(el => { el.scrollTop = 0; });
    await page.waitForFunction(() => getComputedStyle(document.querySelector('.agent-forum-gutter button')).opacity === '1');
    await input.focus();
    await history.evaluate(el => { el.scrollTop = el.scrollHeight; });
    const position = await history.evaluate(el=>({height:el.clientHeight, gap:el.scrollHeight-el.scrollTop-el.clientHeight}));
    assert.ok(initial === 0 && position.height >= 96 && position.gap <= 1, 'History scrolls, not the page');
    check(await input.evaluate(visibleAtCenter), 'Composer must remain visible');
    const counts = {};
    const countRequest = (req) => {
      const pathname = new URL(req.url()).pathname;
      if (["/api/peers", "/api/activity", "/api/threads"].includes(pathname)) {
        counts[pathname] = (counts[pathname] || 0) + 1;
      }
    };
    page.on("request", countRequest);
    const update = page.waitForResponse("**/api/threads");
    const stamp = Math.floor(Date.now() / 1000);
    for (const [i, peer] of data.peers.entries()) {
      peer.last_activity_at = stamp - i;
      mock.emitSse("peer_activity", { actor_handle: peer.handle });
    }
    await update;
    await page.waitForFunction((ts) => Number(document.querySelector(".agent-chip-last-seen").dataset.lastActivityAt) === ts, data.peers[0].last_activity_at);
    await page.waitForLoadState("networkidle");
    // Wait for the highlighted card to settle before measuring any ancestor scroll.
    await page.waitForFunction(() => {
      const pane = document.querySelector("#detail-pane");
      const x = document.querySelector(".fleet-strip-wrap").scrollLeft;
      const point = `${x}:${pane.scrollTop}`;
      window.stableFrames = point === window.previousPoint ? window.stableFrames + 1 : 0;
      window.previousPoint = point;
      return window.stableFrames >= 5;
    });
    page.off("request", countRequest);
    metric.burst = await input.evaluate((el) => ({
      scroll: document.querySelector("#detail-pane").scrollTop,
      preserved: el === window.originalInput && document.activeElement === el && el.value === "Count checked",
    }));
    metric.burst.requests = counts;
    metric.burst.scrollDelta = metric.burst.scroll - initial;
    check(metric.burst.preserved && Math.abs(metric.burst.scrollDelta) <= 1, "Peer activity disrupted the composer");
    check(counts["/api/peers"] <= 2, "Peer activity caused a request per event");
    await shot("draft");
    if (!narrow) {
      data.threads[1].updated_at = stamp;
      mock.emitSse("thread_updated", { thread_id: data.threads[1].id, phase: "inbox" });
      await page.waitForFunction(() => document.querySelector(".forum-topic-row").dataset.threadId === "review-1");
      metric.burst.draftAfterReorder = await input.evaluate((el) => el === window.originalInput && el.value === "Count checked");
      check(metric.burst.draftAfterReorder, "Reordering the default topic cleared a reply draft");
    }

    // Keep the same row under the user's finger when 25 threads arrive above it.
    await nav("mail");
    const middle = { key: 12, measurement: "burstShift" };
    const bursts = narrow
      ? [{ key: 0, measurement: "topBurstShift" }, middle]
      : [middle, { key: 12, measurement: "mixedBurstShift", promote: "review-14" }];
    for (const [batch, { key, measurement, promote }] of bursts.entries()) {
      const target = `.thread-row[data-thread-id="review-${key}"]`;
      const row = page.locator(target);
      await scrollToRow(row);
      const beforeY = await row.evaluate((el) => el.getBoundingClientRect().top);
      if (narrow) {
        await press(`${target} .thread-row-main`);
        await page.waitForSelector(`.thread-detail[data-thread-id="review-${key}"]`);
      }
      if (promote) {
        // A visible neighbor also moves to the head of Messages in this batch.
        check(await page.locator(`.thread-row[data-thread-id="${promote}"]`).evaluate(visibleAtCenter), "Neighbor not visible before burst");
        data.threads.find((t) => t.id === promote).updated_at = stamp + nPeers;
      }
      for (const [i, peer] of data.peers.entries()) {
        const id = `incoming-${batch}-${i}`;
        data.threads.unshift({
          id, title: `New export ${i}`, owner_handle: peer.handle, updated_at: stamp + batch * nPeers + i,
          record: { state: { phase: "inbox" }, approval: { pending: true } },
        });
        mock.emitSse("thread_updated", { thread_id: id, phase: "inbox" });
      }
      const expected = (batch + 2) * nPeers;
      await page.waitForFunction((n) => Number(document.querySelector("#nav-mail-badge").textContent) === n, expected);
      if (narrow) await press("#mobile-back-btn");
      await page.waitForFunction((n) => document.querySelectorAll(".thread-row").length === n, expected);
      const shift = (await row.evaluate((el) => el.getBoundingClientRect().top)) - beforeY;
      metric.list[measurement] = shift;
      check(Math.abs(shift) <= 1, `Thread burst displaced Mail row ${key} (${measurement})`);
      if (promote) {
        const newest = page.locator(".thread-row:not(.request-row)").first();
        check(await newest.getAttribute("data-thread-id") === promote, "Neighbor did not move to the top of Messages");
      }
    }
    await shot("rows");
    metric.touchStarts = await page.evaluate(() => window.touchStarts);
    if (options.hasTouch) check(metric.touchStarts > 0, "No touch input");
    check(!metric.errors.length, "Browser errors");
    return metric;
  } finally {
    await page.close();
    mock.closeAll();
  }
}

async function main() {
  const out = process.argv[2];
  if (out) fs.mkdirSync(out, { recursive: true });
  const { webkit, devices } = await loadPlaywright();
  const browser = await webkit.launch({ executablePath: process.env.WEBKIT_LAUNCHER, headless: true });
  const audit = { engine: browser.version(), bytes: Buffer.byteLength(reportBody()), peers: nPeers, profiles: [] };
  try {
    const profiles = [
      { name: "phone", minRows: 5, ...devices["iPhone 15"] },
      { name: "tablet", minRows: 12, ...devices["iPad Pro 11"] },
      { name: "large", minRows: 12, ...devices["iPad Pro 11"], viewport: { width: 1024, height: 1366 } },
      { name: "desktop", minRows: 8, viewport: { width: 1440, height: 900 } },
      { name: "dark", minRows: 8, viewport: { width: 1440, height: 900 }, colorScheme: "dark" },
    ];
    for (const profile of profiles) {
      const metric = await run(browser, profile, out);
      audit.profiles.push(metric);
      console.log(JSON.stringify(metric));
      if (out) fs.writeFileSync(path.join(out, "touch.json"), JSON.stringify(audit, null, 2));
      if (metric.failures.length) process.exitCode = 1;
    }
  } finally {
    await browser.close();
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) await main();
