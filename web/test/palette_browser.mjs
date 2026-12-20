// Build the synthetic preview, then run: node web/test/palette_browser.mjs <preview>/index.html
import assert from "node:assert/strict";
import { pathToFileURL } from "node:url";
import { cancelledFetch } from './webkit-errors.mjs';

const { chromium, webkit } = await import(process.env.PLAYWRIGHT_MODULE || "playwright-core");
const url = pathToFileURL(process.argv[2]).href;
const active = '#palette-list [aria-selected="true"]';
const focus = page => page.evaluate(() => document.activeElement.id || document.activeElement.className);

async function containFocus(page) {
  const trigger = page.locator("#header-palette-btn");
  await trigger.focus();
  await page.keyboard.press("Enter");
  for (const [key, id] of [["Shift+Tab", "palette-close-btn"], ["Shift+Tab", "palette-input"],
    ["Tab", "palette-close-btn"], ["Tab", "palette-input"]]) {
    await page.keyboard.press(key);
    assert.equal(await focus(page), id, key);
  }
  await page.locator("#nav-settings-btn").focus();
  assert.equal(await focus(page), "palette-input");
  await page.locator(".palette-foot").click();
  assert.equal(await focus(page), "palette-input", "Clicking a hint must not strand focus on the page");
  await page.keyboard.press("Tab");
  await page.keyboard.press("Escape");
  assert.equal(await focus(page), "header-palette-btn");
  await trigger.click();
  await page.mouse.click(5, 5);
  assert.equal(await focus(page), "header-palette-btn");
}

async function backToSearch(page) {
  await page.keyboard.press("/");
  const query = page.locator(".search-form input");
  await query.fill("Trail");
  for (const close of ["Escape", "Control+k", "Enter"]) {
    await page.keyboard.press("Control+k");
    await page.locator("#palette-input").fill("Garden");
    await page.keyboard.press("Tab");
    await page.keyboard.press(close);
    assert.ok(await query.evaluate(node => document.activeElement === node));
    assert.equal(await query.inputValue(), "Trail");
  }
  await page.keyboard.press("Escape");
  assert.equal(await query.count(), 0);
}

async function refilter(page) {
  await page.keyboard.press("Control+k");
  const list = page.locator("#palette-list");
  const input = page.locator("#palette-input");
  await page.keyboard.press("ArrowUp");
  assert.ok(await list.evaluate(node => node.scrollTop > 0));
  await input.fill("a");
  assert.equal(await list.evaluate(node => node.scrollTop), 0);
  for (const key of ["ArrowUp", "ArrowDown", "ArrowDown"]) {
    await page.keyboard.press(key);
    assert.ok(await page.locator(active).evaluate(node => {
      const box = node.closest('[role="listbox"]').getBoundingClientRect();
      const item = node.getBoundingClientRect();
      return item.top >= box.top - 1 && item.bottom <= box.bottom + 1;
    }), `Selected result must stay visible after ${key}`);
  }
  await input.fill("zzzzzzzzzzzzzzzz");
  await page.keyboard.press("Enter");
  assert.equal(await focus(page), "palette-input");
  assert.equal(await input.getAttribute("aria-activedescendant"), null);
  await input.fill("Snooze");
  assert.equal(await page.locator(`${active} .palette-option-title`).textContent(), "Snooze");
  await input.fill("");
  for (const filter of ['Artifacts', 'Snoozed', 'All']) {
    await page.keyboard.press('ArrowDown');
    assert.equal(await page.locator(`${active} .palette-option-title`).textContent(), filter);
  }
  await page.keyboard.press("Enter");
  assert.equal(await page.locator('.mail-filter-pill[aria-selected="true"]').getAttribute("data-mail-filter"), "all");
}

async function selectThread(page) {
  await page.locator(".request-row .thread-row-main").first().focus();
  await page.keyboard.press("Control+k");
  await page.locator("#palette-input").fill("Trail");
  await page.keyboard.press("ArrowDown");
  const title = await page.locator(`${active} .palette-option-title`).textContent();
  // A different active thread changes the available actions, not this choice.
  await page.locator(".request-row .thread-row-main").nth(1).evaluate(node => node.click());
  await page.keyboard.press("Enter");
  assert.equal(await page.locator(".thread-detail-title").textContent(), title);
  assert.equal(await page.locator('.thread-row-main[aria-current="true"]:focus').count(), 1);
}

async function narrowThread(page) {
  await page.setViewportSize({ width: 390, height: 700 });
  const origin = page.locator(".request-row .thread-row-main").first();
  await origin.focus();
  await page.keyboard.press("Control+k");
  const input = page.locator("#palette-input");
  await input.dispatchEvent("keydown", { key: "BrowserBack" });
  assert.ok(await origin.evaluate(node => document.activeElement === node));
  await page.keyboard.press("Control+k");
  await input.fill("Trail");
  await page.keyboard.press("ArrowDown");
  const title = await page.locator(`${active} .palette-option-title`).textContent();
  await page.keyboard.press("Enter");
  assert.equal(await page.locator(".thread-detail-title").textContent(), title);
  assert.equal(await focus(page), "mobile-back-btn");
}

async function updatedTarget(page) {
  await page.keyboard.press("Control+k");
  await page.locator("#palette-input").fill("Move to Trash");
  assert.equal(await page.locator(`${active} .palette-option-title`).textContent(), "Move to Trash");
  // A programmatic selection simulates the active thread changing under an open palette.
  await page.locator(".request-row .thread-row-main").nth(1).evaluate(node => node.click());
  assert.equal(await page.locator(active).count(), 0, "Do not redirect a destructive command to another thread");
  await page.keyboard.press("Enter");
  assert.equal(await focus(page), "palette-input");
  await page.keyboard.press("ArrowDown");
  const current = await page.locator('.thread-row-main[aria-current="true"] .thread-title').textContent();
  assert.equal(await page.locator(`${active} .palette-option-sub`).textContent(), current);
}

async function run(browserType) {
  const executablePath = browserType === webkit ? process.env.WEBKIT_LAUNCHER : undefined;
  const browser = await browserType.launch({ executablePath });
  try {
    const journeys = [containFocus, backToSearch, refilter, updatedTarget, selectThread, narrowThread];
    const results = await Promise.allSettled(journeys.map(async journey => {
      const page = await browser.newPage({ offline: true, viewport: { width: 1280, height: 720 } });
      const errors = [];
      page.on("pageerror", error => { if (!cancelledFetch(error)) errors.push(error.message); });
      await page.goto(url);
      await page.locator(".request-row").first().waitFor();
      await journey(page);
      assert.deepEqual(errors, []);
    }));
    for (const [index, result] of results.entries()) {
      console.log(browserType.name(), journeys[index].name, result.status);
      if (result.status === "rejected") {
        console.error(result.reason);
        process.exitCode = 1;
      }
    }
  } finally {
    await browser.close();
  }
}
for (const result of await Promise.allSettled([run(chromium), run(webkit)])) {
  if (result.status === "rejected") throw result.reason;
}
