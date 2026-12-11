// PLAYWRIGHT_MODULE=/path/to/playwright-core/index.mjs node --test scripts/build-preview.test.mjs
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { buildDemoFixtures } from "./preview-fixtures.mjs";

const root = mkdtempSync(join(import.meta.dirname, ".preview-test-"));
const cli = join(import.meta.dirname, "build-preview.mjs");
const output = join(root, "offline preview");
let html;
after(() => rmSync(root, { recursive: true, force: true }));

test("fixture data: 8 requests and 32 reports, plus one answer in All", () => {
  for (const now of [1000000, 1750000000, 2147483648]) {
    const { threads, activity } = buildDemoFixtures(now);
    assert.ok(activity.length >= 5);
    assert.ok(activity.some((ev, i) => i && ev.from_handle === activity[i - 1].from_handle));
    assert.ok(activity.every(a => a.body && a.from_handle !== a.to_handle));
    const inbox = threads.filter(t => t.record.state.phase === "inbox");
    const requests = inbox.filter(t => t.record.approval.pending || t.delivery?.stage === "waiting_human");
    const reports = inbox.filter(t => !requests.includes(t));
    assert.equal(threads.length, 41);
    assert.equal(requests.length, 8);
    assert.equal(reports.length, 32);
    assert.ok(reports.every(t => t.artifact.kind === "markdown" && !t.delivery));
    assert.ok(requests.every(t => t.artifact.kind === "form" && t.delivery.stage === "waiting_human"));
    for (const key of ["id", "slug", "title", "summary", "artifact_id", "updated_at"]) {
      assert.equal(new Set(threads.map(t => t[key])).size, threads.length, key);
    }
    let previous = now;
    for (const t of threads) {
      assert.ok(t.created_at <= t.updated_at && t.updated_at < previous);
      previous = t.updated_at;
      assert.equal(t.artifact.id, t.artifact_id);
      assert.equal(t.artifact.thread_id, t.id);
      assert.equal(t.messages.length, t.message_count);
      assert.ok(t.messages.every(m => m.thread_id === t.id && m.created_at <= t.updated_at));
      assert.ok(t.participants.some(p => p.handle === t.owner_handle));
    }
    const simple = requests.filter(({ artifact: a }) => a.fields.length === 1 && a.fields[0].kind === "choice");
    assert.ok(simple.length >= 5);
    assert.ok(simple.every(t => !t.artifact.fields[0].default && !t.artifact.submittedAt));
    assert.ok(requests.every(t => t.messages.every(m => m.body !== t.artifact.description)),
      "The discussion must add context instead of repeating the question.");
    assert.equal(simple[0].title, "Deploy release 0.6?");
    assert.deepEqual(simple[0].artifact.fields[0].options, ["Yes", "No"]);
    const approval = requests.filter(t => t.artifact.fields.some(f => f.kind === "confirm" && f.required));
    assert.equal(approval.length, 1);
    assert.deepEqual(approval[0].artifact.fields[0].options, ["staging", "production"]);
    assert.ok(requests.some(t => t.artifact.description && t.artifact.media?.some(m => m.kind === "diagram")));
    assert.ok(requests.some(t => t.artifact.fields.length >= 8));
    const done = threads.find(t => t.record.state.phase === "settled");
    assert.equal(done.delivery.stage, "picked_up");
    assert.ok(done.artifact.submittedAt < done.delivery.updated_at);
    assert.ok(done.delivery.updated_at <= done.messages.at(-1).created_at);
    assert.equal(done.messages.at(-1).author_handle, done.delivery.picked_up_by_handle);
    assert.ok(Object.keys(done.artifact.answers).length > 0);
    assert.ok(!/https?:|@|\b(?:\d{1,3}\.){3}\d{1,3}\b|password|token|\.internal\b/i.test(JSON.stringify(threads)));
  }
});

test("the CLI refuses a missing destination or a nonempty directory", () => {
  const marker = join(root, "index.html");
  writeFileSync(marker, "keep");
  for (const [args, error] of [[[], /usage:/i], [[root], /empty/i]]) {
    const result = spawnSync(process.execPath, [cli, ...args], { encoding: "utf8" });
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, error);
  }
  assert.equal(readFileSync(marker, "utf8"), "keep");
});

before(() => {
  execFileSync(process.execPath, [cli, output]);
  html = readFileSync(join(output, "index.html"), "utf8");
});

test("the export is one self-contained document with a single classic script", () => {
  assert.deepEqual(readdirSync(output), ["index.html"]);
  assert.equal(html.match(/<script\b/gi)?.length, 1);
  assert.ok(html.includes("<script>") && html.includes("</script>"));
  assert.ok(html.includes("<title>Postbox · Demo</title>"));
  assert.ok(html.includes("connect-src 'none'") && html.includes("form-action 'none'"));
  assert.ok(html.includes("data:font/woff2;base64,"));
  assert.ok(!/\b(?:localStorage|sessionStorage|EventSource|indexedDB)\b|\.serviceWorker\.register\(|\/api\/|pb_demo_|\/paintings\b|\.webmanifest|\bhttps?:\/\/(?!www\.w3\.org\/2000\/svg)/i.test(html));
});

// Route only the synthetic document. No HTTP server, live origin or browser profile.
for (const framed of [false, true]) {
  for (const mobile of [false, true]) {
    test(`offline ${mobile ? "phone" : "desktop"}, ${framed ? "opaque sandbox" : "top level"}`, async t => {
      const { chromium } = await import(process.env.PLAYWRIGHT_MODULE || "playwright-core");
      const browser = await chromium.launch();
      t.after(() => browser.close());
      const context = await browser.newContext({
        viewport: mobile ? { width: 375, height: 812 } : { width: 1280, height: 850 },
        // The init script below guards access. Playwright's own block script reads
        // serviceWorker before the guard, which throws in an opaque frame.
        offline: true, hasTouch: mobile, isMobile: mobile,
      });
      const page = await context.newPage();
      page.setDefaultTimeout(3500);
      const problems = [];
      page.on("pageerror", e => problems.push(e.message));
      page.on("console", m => { if (m.type() === "error") problems.push(m.text()); });
      page.on("popup", () => problems.push("popup"));
      await context.addInitScript(() => {
        function deny(target, key) {
          Object.defineProperty(target, key, { get() {
            console.error(`Forbidden preview access: ${key}`);
            throw new Error(`No ${key}`);
          } });
        }
        for (const key of ["fetch", "XMLHttpRequest", "WebSocket", "EventSource", "open", "localStorage", "sessionStorage", "indexedDB", "caches"]) {
          deny(window, key);
        }
        deny(document, "cookie");
        deny(navigator, "serviceWorker");
        deny(navigator, "credentials");
      });
      const url = "https://preview.invalid/index.html?demo=0";
      const outer = "https://preview.invalid/frame";
      await context.route("**/*", route => {
        const req = route.request();
        if (req.isNavigationRequest() && [url, outer].includes(req.url())) {
          return route.fulfill({ contentType: "text/html", body: req.url() === url ? html :
            `<meta name="viewport" content="width=device-width"><iframe sandbox="allow-scripts" style="position:fixed;inset:0;width:100%;height:100%;border:0" src="${url}"></iframe>` });
        }
        problems.push(`Unexpected ${req.resourceType()}`);
        return route.abort();
      });
      await page.goto(framed ? outer : url);
      const view = framed ? page.frames()[1] : page.mainFrame();
      assert.deepEqual(problems, []);
      const select = async locator => mobile ? locator.tap() : locator.click();
      assert.equal(await view.locator('#new-thread-btn, #new-thread-modal').count(), 0);
      assert.equal(await view.locator('.forum-header:visible').count(), mobile ? 0 : 1);
      if (!mobile) assert.equal(await view.locator('.thread-origin .forum-jump-link').count(), 1);
      const rows = view.locator(".thread-row-main");
      await rows.first().waitFor();
      assert.ok(await view.getByText(/Demo/).first().count());
      assert.equal(await view.evaluate(() => document.documentElement.scrollWidth > innerWidth), false);
      await select(rows.filter({ hasText: "Deploy release 0.6?" }));
      const form = view.locator(".postbox-form");
      assert.equal(await view.locator('.form-skip, .forum-composer').count(), 0);
      assert.equal(await view.locator('html').getAttribute('data-theme-id'), 'postmark-light');
      const submit = form.getByRole('button', {name:'Submit', exact:true});
      const feedback = form.getByRole('textbox',{name:/Additional feedback/});
      const note = 'Use version 0.5.\n<keep this literal>';
      await feedback.fill(note);
      assert.ok(await submit.isEnabled());
      const submitRect = await submit.boundingBox();
      await select(submit);
      const override = form.getByRole('button',{name:'Send anyway'});
      assert.ok(await override.isVisible());
      const inputRect = await feedback.boundingBox();
      const actionsRect = await form.locator('.form-actions').boundingBox();
      const reviewRect = await form.getByRole('button', {name:'Review'}).boundingBox();
      if (mobile) assert.ok(Math.abs(reviewRect.y - submitRect.y) <= 1, 'Keep the main action in place');
      assert.ok(inputRect.y + inputRect.height <= actionsRect.y, 'The override cannot obscure the feedback');
      assert.equal(await view.locator('.answer-receipt').count(), 0);
      await select(form.getByRole('button',{name:'Review'}));
      assert.ok(!await override.isVisible());
      await select(form.getByText('No', {exact:true}));
      if (!mobile) await select(rows.filter({hasText:'Which map should open first?'}));
      assert.equal(await view.locator(".answer-receipt").count(), 0);
      if (mobile) await select(view.locator("#mobile-back-btn"));
      assert.equal(await view.locator(".request-row").count(), 8);
      await select(rows.filter({hasText:"Deploy release 0.6?"}));
      assert.equal(await form.locator('input:checked').inputValue(), "No");
      assert.equal(await feedback.inputValue(), note);
      await select(form.getByText("Yes", { exact: true }));
      const bounds = await form.evaluate(el => {
        const option = el.querySelector('.choice-item');
        const radio = option.querySelector('input');
        const ink = getComputedStyle(radio).borderTopColor;
        const luminance = color => color.match(/[0-9.]+/g).slice(0,3).reduce((sum,n,i) => {
          const c = Number(n) / 255;
          return sum + (c <= .04045 ? c/12.92 : ((c+.055)/1.055)**2.4)*[.2126,.7152,.0722][i];
        },0);
        const bg=luminance(getComputedStyle(document.body).backgroundColor);
        return {
          contrast:(bg+.05)/(luminance(ink)+.05),
          border:(bg+.05)/(luminance(getComputedStyle(option).borderTopColor)+.05),
          bottom:el.querySelector('button[type="submit"]').getBoundingClientRect().bottom,
          boundary:document.querySelector('#detail-pane').getBoundingClientRect().bottom,
        };
      });
      assert.ok(bounds.contrast >= 3 && bounds.border >= 3, "Radio and choice outlines need 3:1 contrast");
      if (mobile) assert.ok(Math.abs(bounds.boundary - bounds.bottom) <= 16, "Send stays at the bottom");
      await select(form.getByText("No", { exact: true }));
      await select(form.locator('button[type="submit"]'));
      await view.getByText(/answer sent|sent, waiting|sent to|answer recorded/i).first().waitFor();
      const record = view.locator(".answer-slip");
      assert.equal(await record.locator('dd').innerText(), 'No');
      assert.equal(await record.locator('.receipt-feedback').innerText(), note);
      assert.equal(await record.locator(".receipt-heading").innerText(), "Your answer to release");
      assert.equal(await record.locator(".delivery-pill").count(), 1);
      assert.ok(await record.locator("time").isVisible());
      assert.equal(await record.locator(".receipt-saved span").isVisible(), false);
      if (!mobile) {
        const comment = view.getByRole('textbox', { name: 'Reply to thread' });
        assert.equal(await view.locator('.reply-shortcut').isVisible(), false);
        await comment.focus();
        const keys = view.locator('.reply-shortcut kbd');
        assert.deepEqual(await keys.allTextContents(), ['⌘', 'Enter']);
        assert.ok(await keys.evaluateAll(([cmd, key]) =>
          key.getBoundingClientRect().left - cmd.getBoundingClientRect().right >= 6));
        await comment.blur();
      }
      await select(view.locator('.form-edit'));
      assert.equal(await feedback.inputValue(), note);
      assert.equal(await view.locator('.forum-composer').count(), 0);
      await feedback.fill('');
      await select(submit);
      await record.waitFor();
      assert.equal(await record.locator('.receipt-feedback').count(), 0);
      await select(view.locator('.form-next'));
      await feedback.fill('I need a third option.');
      await feedback.press('Control+Enter');
      assert.ok(await override.isVisible(), 'Leaving the feedback box must not cancel the override');
      await feedback.press('Control+Enter');
      assert.equal(await record.count(), 0, 'The shortcut must not confirm an incomplete send');
      await select(override);
      await record.waitFor();
      assert.equal(await record.locator('.receipt-feedback').innerText(), 'I need a third option.');
      assert.match(await record.locator('.receipt-unanswered').innerText(), /Default layer/);
      assert.equal(await view.locator('.form-next').count(),1);
      if (mobile) await select(view.locator('#mobile-back-btn'));
      await select(rows.filter({hasText:'Approve a Harbor Ledger update?'}));
      await select(form.locator('.confirm-item'));
      await select(submit);
      assert.match(await form.locator('.partial-notice').innerText(), /will not grant approval/);
      await select(override);
      await record.waitFor();
      assert.equal(await record.locator('.receipt-heading').innerText(),'No approval granted');
      assert.match(await record.locator('.receipt-unanswered').innerText(),/Deployment target/);
      assert.equal(await record.locator('dd').innerText(), 'Approve the update for the selected target');
      await page.reload();
      const fresh = framed ? page.frames()[1] : page.mainFrame();
      await select(fresh.locator(mobile ? '[data-mobile-tab="settings"]' : "#nav-settings-btn"));
      await fresh.locator(".settings-view").waitFor();
      assert.equal(await fresh.locator('input[type="password"], input[type="file"], a[href]:not([href^="#"])').count(), 0);
      assert.deepEqual(problems, []);
    });
  }
}
