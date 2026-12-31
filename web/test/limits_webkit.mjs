// POSTBOX_WEB_DIR points at this checkout when the test uses a prebuilt hub.
import assert from 'node:assert/strict';
import test from 'node:test';
import { browser, hub, open, password, publish } from './stage_hub.mjs';
import { loadPlaywright } from './ux_stability_gate.mjs';
import { webFromDisk } from './web_dir.mjs';
import { cancelledFetch } from './webkit-errors.mjs';

const { devices } = await loadPlaywright();
const file = rev => ({ 'index.html': '<!doctype html><h1>Version ' + rev + '</h1>' });
const made = publish('History', file(1));
for (let rev = 2; rev <= 15; rev++) publish('History', file(rev), '--update', made.id);
const response = await fetch(hub.origin + '/api/artifacts', {
  method: 'POST', headers: { authorization: 'Bearer ' + hub.token, 'content-type': 'application/json' },
  body: JSON.stringify({ title: 'Decision', kind: 'form', payload: { fields: [{ id: 'ok', type: 'confirm', label: 'Apply' }] } }),
});
assert.ok(response.ok, String(response.status));
const form = (await response.json()).artifact;

for (const device of ['iPad Pro 11', 'iPhone 15']) {
  test(device + ': page through activity and artifacts, open revision 1 and edit feedback', async t => {
    const page = await browser.newPage({ ...devices[device], serviceWorkers: 'block' });
    const errors = [];
    page.on('pageerror', error => {
      if (!cancelledFetch(error) && !/^Service Worker is disabled/.test(error.message)) errors.push(error.message);
    });
    t.after(async () => { await page.close(); assert.deepEqual(errors, []); });
    t.diagnostic(JSON.stringify({ engine: browser.version(), viewport: page.viewportSize() }));
    page.setDefaultTimeout(10_000);
    await webFromDisk(page.context());
    // The prebuilt hub supplies real sessions, revisions and forms. Model the new list protocol only.
    const more = route => new URL(route.request().url()).searchParams.get('offset') === '1';
    await page.route(url => url.pathname === '/api/activity', route => {
      const tail = more(route);
      const item = { id: tail ? 'a' : 'b', kind: 'send', from_handle: 'one', to_handle: 'two',
        at: tail ? 10 : 12, body: tail ? 'Earlier item' : 'Latest item' };
      return route.fulfill({ json: { items: [item], has_more: !tail, next_offset: tail ? null : 1 } });
    });
    await page.route(url => url.pathname === '/api/library', route => route.fulfill({ status: 404, json: {} }));
    await page.route(url => url.pathname === '/api/artifacts', route => {
      const tail = more(route);
      const item = { id: tail ? form.id : made.id, updated_at: tail ? 10 : 12,
        title: tail ? 'Decision' : 'History', kind: tail ? 'form' : 'html' };
      return route.fulfill({ json: tail ? { artifacts: [item] } : { artifacts: [item], has_more: true, next_offset: 1 } });
    });
    await page.goto(hub.origin + '/mail');
    await page.locator('#password-input').fill(password);
    await page.getByRole('button', { name: 'Sign in' }).tap();
    await page.locator('#password-input').waitFor({ state: 'detached' });
    await open(page, made.id);
    await page.locator('.thread-more-btn:visible').tap();
    const revisions = page.getByRole('menuitemradio');
    await revisions.first().waitFor();
    assert.equal(await revisions.count(), 15);
    await page.getByRole('menuitemradio', { name: 'Revision 1', exact: true }).tap();
    await page.locator('iframe.stage-frame').contentFrame().getByText('Version 1', { exact: true }).waitFor();
    const go = hash => page.evaluate(value => { location.hash = value; }, hash);
    await go('#/agents');
    await page.getByRole('tab', { name: 'Stream' }).tap();
    const older = page.getByRole('button', { name: 'Load older activity' });
    await older.tap();
    await page.getByText('Earlier item', { exact: true }).waitFor();
    assert.ok(await older.isHidden());
    await go('#/library');
    const moreArtifacts = page.getByRole('button', { name: 'Load more artifacts' });
    if (device === 'iPad Pro 11') {
      await moreArtifacts.focus();
      await moreArtifacts.press('Enter');
    } else await moreArtifacts.tap();
    const decision = page.locator('.card', { hasText: 'Decision' });
    await decision.waitFor();
    if (device === 'iPad Pro 11') {
      assert.equal(await page.evaluate(() => document.activeElement.className), 'library-results');
    }
    await go('#/agents');
    await page.getByRole('tab', { name: 'Stream' }).waitFor();
    const tail = page.waitForResponse(res => {
      const url = new URL(res.url());
      return url.pathname === '/api/artifacts' && url.searchParams.get('offset') === '1';
    });
    await go('#/library');
    await tail;
    await page.locator('.library[aria-busy=false]').waitFor();
    assert.equal(await page.locator('.library-count').first().textContent(), '2');
    await decision.tap();
    const feedback = page.locator('.form-feedback textarea');
    await feedback.fill('x'.repeat(64_001));
    await page.getByText('Remove 1 character.', { exact: true }).waitFor();
    await feedback.fill('x'.repeat(64_000));
    assert.equal(await feedback.getAttribute('aria-invalid'), 'false');
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
  });
}
