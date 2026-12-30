// The sign-in screen, Settings and bulk results on a real hub, with touch.
//   cargo build -p postbox-cli && node --test web/test/settings_webkit.mjs
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { hub, password, post, publish, signedIn } from './stage_hub.mjs';

const headers = { authorization: `Bearer ${hub.token}`, 'content-type': 'application/json' };
const topic = async (slug, title) => {
  const answer = await fetch(`${hub.origin}/api/threads`, { method: 'POST', headers, body: JSON.stringify({ slug, title, initial_phase: 'inbox', body: title }) });
  assert.ok(answer.ok, String(answer.status));
  const made = await answer.json();
  return made.id ?? made.thread.id;
};
const first = await topic('one', 'Private topic one');
await topic('two', 'Private topic two');

const row = (page) => page.locator('.thread-row');
const notice = (page, text) => page.locator('#notice-bar').getByText(text);
const release = () => { let go; const held = new Promise((done) => { go = done; }); return { held, go }; };
const settleRoute = async (op) => {
  try {
    await op();
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    if (!/closed|already handled|intercepted|aborted/i.test(msg)) {
      throw err;
    }
  }
};
/** The hub refuses the next request of the page, because its session ended. */
const endSession = async (page) => {
  await page.context().clearCookies();
  await topic(`end-${crypto.randomUUID()}`, 'Private topic later');
  await page.locator('.auth-gate').waitFor();
};
const signIn = async (page) => {
  await page.locator('#auth-password-input').fill(password);
  await page.locator('.auth-submit-btn').tap();
};
/** Agents write all the time, and the hub needs longer for its list than the time between two posts. */
const busyHub = async (t, page) => {
  let writes = 0;
  let stopped = false;
  let inFlight = false;
  let writeErr = null;
  const waiters = new Set();
  const notifyWaiters = () => {
    for (const check of [...waiters]) check();
  };
  const stop = () => {
    if (stopped) return;
    stopped = true;
    clearInterval(timer);
    notifyWaiters();
  };
  const waitForMoreWrites = (needed) => {
    const target = writes + needed;
    if (stopped || writes >= target) return Promise.resolve();
    return new Promise((done) => {
      const check = () => {
        if (stopped || writes >= target) {
          waiters.delete(check);
          done();
        }
      };
      waiters.add(check);
    });
  };
  await page.route('**/api/threads', async (route) => {
    await waitForMoreWrites(2);
    await settleRoute(() => route.continue());
  });
  let writing = Promise.resolve();
  const timer = setInterval(() => {
    if (stopped || inFlight) return;
    inFlight = true;
    writing = post(first, 'News')
      .then(() => {
        writes += 1;
        notifyWaiters();
      })
      .catch((err) => {
        writeErr = err;
        stop();
      })
      .finally(() => {
        inFlight = false;
      });
  }, 150);
  page.once('close', stop);
  t.after(async () => {
    stop();
    await writing;
    if (writeErr) throw writeErr;
  });
};
const settings = async (page) => {
  await page.evaluate(() => { location.hash = '#/settings'; });
  await page.locator('.settings-view').waitFor();
};

for (const profile of ['iPad', 'iPhone']) {
  test(`${profile}: the sign-in screen of an ended session shows no topic and no commands`, async (t) => {
    const { page } = await signedIn(t, profile);
    await row(page).first().waitFor();
    const palette = page.locator('#command-palette');
    // The palette can be open when the session ends.
    await page.keyboard.press('Control+k');
    await palette.waitFor();
    await endSession(page);
    await palette.waitFor({ state: 'hidden' });
    await page.evaluate(() => document.activeElement?.blur());
    await page.keyboard.press('Control+k');
    await page.keyboard.press('/');
    await page.waitForTimeout(200);
    assert.equal(await palette.isVisible(), false);
    assert.doesNotMatch(await page.locator('body').innerText(), /Private topic/);
    // Settings stays open to a signed-out reader. It must not lead to the topics either.
    await settings(page);
    assert.equal(await page.locator('#header-palette-btn').isVisible(), false);
    assert.equal(await page.locator('#header-search-btn').isVisible(), false);
    await page.keyboard.press('Control+k');
    await page.waitForTimeout(200);
    assert.equal(await palette.isVisible(), false);
  });
}

test('a sign-in that the hub does not answer shows no topic of the last session', async (t) => {
  const { page } = await signedIn(t, 'iPad');
  await row(page).first().waitFor();
  await endSession(page);
  await page.route('**/api/**', (route) => route.abort());
  await page.getByText('Use bearer token').tap();
  await page.getByLabel('Bearer token').fill('not-a-token');
  await page.locator('.auth-token-form button').tap();
  await page.waitForTimeout(1500);
  await page.keyboard.press('Control+k');
  assert.ok(await page.locator('.auth-gate').isVisible());
  assert.equal(await page.locator('#command-palette').isVisible(), false);
  assert.doesNotMatch(await page.locator('body').innerText(), /Private topic/);
  await page.unroute('**/api/**');
  await page.locator('#auth-password-input').fill(password);
  await page.locator('.auth-submit-btn').tap();
  await row(page).first().waitFor();
});

test('a sign-in shows the topics while events arrive faster than the list answers', async (t) => {
  const { page } = await signedIn(t, 'iPad');
  await row(page).first().waitFor();
  await endSession(page);
  await busyHub(t, page);
  await signIn(page);
  await row(page).first().waitFor({ timeout: 6000 });
  assert.equal(await page.locator('.auth-gate').count(), 0);
  await topic('under-load', 'A topic under load');
  await row(page).filter({ hasText: 'A topic under load' }).waitFor({ timeout: 6000 });
});

/** Holds the next list, which the hub makes now. `later` decides on each list after it. */
const olderList = async (page, later = (route) => route.continue()) => {
  const slow = release();
  const made = release();
  let lists = 0;
  await page.route('**/api/threads', async (route) => {
    if (route.request().method() !== 'GET') return route.continue();
    lists += 1;
    if (lists > 1) return later(route, lists);
    const answer = await route.fetch();
    made.go();
    await slow.held;
    return settleRoute(() => route.fulfill({ response: answer }));
  });
  await post(first, 'News');
  await made.held;
  return { answer: async () => { slow.go(); await page.waitForTimeout(600); }, lists: () => lists };
};

for (const profile of ['iPad', 'iPhone']) {
  test(`${profile}: a topic that a link opens stays open when an older list answers`, async (t) => {
    const { page } = await signedIn(t, profile);
    await row(page).first().waitFor();
    // Lists after the older one do not answer, so only the older one can close the topic.
    const older = await olderList(page, () => null);
    const id = await topic(`new-${profile}`, 'A new question');
    await page.evaluate((to) => { location.hash = to; }, `#/thread/${id}`);
    const open = page.locator(`.thread-detail[data-thread-id="${id}"]`);
    await open.waitFor();
    await older.answer();
    assert.ok(await open.isVisible());
    assert.equal(await page.evaluate(() => location.hash), `#/thread/${id}`);
    await page.unrouteAll({ behavior: 'ignoreErrors' });
  });
}

test('a link that opens before a slow first list does not make that list longer', async (t) => {
  const { page } = await signedIn(t, 'iPhone');
  const { id, thread } = publish('cold', { 'report.md': '# From a notification' });
  // The old page must not take the first list.
  await page.goto('about:blank');
  const slow = release();
  let lists = 0;
  await page.route('**/api/threads', async (route) => {
    lists += 1;
    if (lists > 1) return null;
    await slow.held;
    return route.continue();
  });
  // The page gets the topic itself after 800 ms, because the list takes longer.
  const got = page.waitForResponse((response) => response.url().endsWith(`/api/threads/${thread}`));
  await page.goto(`${hub.origin}/mail#/artifact/${id}`);
  await got;
  await page.waitForTimeout(700);
  slow.go();
  await page.locator(`.thread-detail[data-thread-id="${thread}"]`).waitFor({ timeout: 3000 });
  await page.waitForTimeout(500);
  assert.ok(await page.locator(`.thread-detail[data-thread-id="${thread}"]`).isVisible());
  await page.evaluate(() => { location.hash = '#/mail/inbox'; });
  await row(page).filter({ hasText: 'Private topic one' }).waitFor({ timeout: 3000 });
  await page.unrouteAll({ behavior: 'ignoreErrors' });
});

test('artifacts that the reader marked as read stay read when an older list answers', async (t) => {
  const { page } = await signedIn(t, 'iPad');
  for (const name of ['read-1', 'read-2']) publish(name, { 'report.md': `# Report ${name}` });
  await page.evaluate(() => { location.hash = '#/mail/artifacts'; });
  await page.locator('#mark-artifacts-read').waitFor();
  await page.waitForTimeout(700);
  const older = await olderList(page, () => null);
  await page.locator('#mark-artifacts-read').tap();
  await page.locator('#mark-artifacts-read').waitFor({ state: 'hidden' });
  // The button hides at the tap. The hub saves the marks after it.
  await page.waitForTimeout(700);
  await older.answer();
  assert.equal(await page.locator('#mark-artifacts-read').isVisible(), false);
  await page.unrouteAll({ behavior: 'ignoreErrors' });
});

test('a new list follows an older one that lacks a change', async (t) => {
  const { page } = await signedIn(t, 'iPad');
  const id = await topic('quiet', 'A quiet topic');
  await page.locator(`.thread-row[data-thread-id="${id}"]`).waitFor();
  await page.evaluate((to) => { location.hash = to; }, `#/thread/${id}`);
  await page.locator(`.thread-detail[data-thread-id="${id}"]`).waitFor();
  await page.waitForTimeout(700);
  // The hub gets neither this command nor the read mark of the next topic, so no event asks for a list.
  await page.route('**/read', (route) => route.abort());
  await page.route('**/command', (route) => route.fulfill({ contentType: 'application/json', body: '{"next":{"state":{"phase":"snoozed"}}}' }));
  const older = await olderList(page);
  await page.waitForTimeout(500);
  assert.equal(older.lists(), 1);
  await page.evaluate(() => document.activeElement?.blur());
  await page.keyboard.press('s');
  await page.waitForTimeout(600);
  assert.equal(older.lists(), 1);
  await older.answer();
  assert.equal(older.lists(), 2);
  await page.unrouteAll({ behavior: 'ignoreErrors' });
});

test('a topic that the reader trashed stays in Trash when an older Trash list answers', async (t) => {
  const { page } = await signedIn(t, 'iPad');
  const id = await topic('to-trash', 'A topic for the Trash');
  await page.locator(`.thread-row[data-thread-id="${id}"]`).waitFor();
  await page.evaluate((to) => { location.hash = to; }, `#/thread/${id}`);
  await page.locator(`.thread-detail[data-thread-id="${id}"]`).waitFor();
  await page.waitForTimeout(700);
  const slow = release();
  const made = release();
  await page.route('**/api/trash', async (route) => {
    const answer = await route.fetch();
    made.go();
    await slow.held;
    await settleRoute(() => route.fulfill({ response: answer }));
  }, { times: 1 });
  await post(first, 'News');
  await made.held;
  // Later lists do not answer, so the older Trash list is the only one after the command.
  await page.route('**/api/threads', () => null);
  await page.evaluate(() => document.activeElement?.blur());
  await page.keyboard.press('Delete');
  await notice(page, 'Moved to Trash.').waitFor();
  slow.go();
  await page.waitForTimeout(400);
  await page.evaluate(() => { location.hash = '#/mail/trash'; });
  await page.locator(`.thread-row[data-thread-id="${id}"]`).waitFor({ timeout: 3000 });
  await page.unrouteAll({ behavior: 'ignoreErrors' });
});

test('an older list does not hide that the newest one failed', async (t) => {
  const { page } = await signedIn(t, 'iPad');
  await row(page).first().waitFor();
  const failed = release();
  const older = await olderList(page, async (route, count) => {
    if (count !== 2) return route.continue();
    await route.fulfill({ status: 500, contentType: 'application/json', body: '{"error":"The hub is busy."}' });
    return failed.go();
  });
  await topic('after-failure', 'Private topic of the failed list');
  await failed.held;
  const badge = page.locator('#sync-status');
  await page.waitForFunction(() => document.querySelector('#sync-status').dataset.sync === 'error');
  const shown = await badge.getAttribute('data-sync');
  assert.equal(shown, 'error');
  await older.answer();
  assert.equal(await badge.getAttribute('data-sync'), shown);
  await page.unrouteAll({ behavior: 'ignoreErrors' });
});

test('the reader\'s own change stays while an older list answers', async (t) => {
  const { page } = await signedIn(t, 'iPad');
  const id = await topic('leaving', 'A topic that leaves');
  const leaving = page.locator(`.thread-row[data-thread-id="${id}"]`);
  await leaving.waitFor();
  await page.evaluate((to) => { location.hash = to; }, `#/thread/${id}`);
  await page.locator(`.thread-detail[data-thread-id="${id}"]`).waitFor();
  // The read mark of the open topic is a change too. It is over before the slow list starts.
  await page.waitForTimeout(700);
  // The next list is from before the change, and it answers after the change.
  const slow = release();
  const asked = page.waitForRequest('**/api/threads');
  await page.route('**/api/threads', async (route) => {
    const answer = await route.fetch();
    await slow.held;
    await route.fulfill({ response: answer });
  }, { times: 1 });
  await post(first, 'News');
  await asked;
  await page.waitForTimeout(300);
  // Later lists do not answer, so only the older one can bring the topic back.
  await page.route('**/api/threads', (route) => (route.request().method() === 'GET' ? null : route.continue()));
  await page.evaluate(() => document.activeElement?.blur());
  await page.keyboard.press('s');
  await leaving.waitFor({ state: 'detached' });
  slow.go();
  await page.waitForTimeout(600);
  assert.equal(await leaving.count(), 0);
  await page.unrouteAll({ behavior: 'ignoreErrors' });
});

test('an answer on its way does not hold the sign-in screen', async (t) => {
  const { page } = await signedIn(t, 'iPad');
  const id = await topic('form', 'A question');
  const form = await fetch(`${hub.origin}/api/artifacts`, { method: 'POST', headers, body: JSON.stringify({ title: 'Ready?', kind: 'form', thread_id: id, payload: { fields: [{ id: 'go', type: 'choice', label: 'Ready?', options: ['Yes', 'No'] }] } }) });
  assert.ok(form.ok, String(form.status));
  await page.evaluate((to) => { location.hash = to; }, `#/thread/${id}`);
  const slow = release();
  t.after(slow.go);
  await page.route('**/api/artifacts/*/answers', async (route) => {
    if (route.request().method() !== 'POST') return route.continue();
    await slow.held;
    await settleRoute(() => route.abort());
  });
  await page.getByText('Yes', { exact: true }).tap();
  const sent = page.waitForRequest((request) => request.method() === 'POST' && request.url().endsWith('/answers'));
  await page.locator('.thread-detail form button[type="submit"]').tap();
  await sent;
  await page.context().clearCookies();
  await page.evaluate(() => { dispatchEvent(new Event('offline')); dispatchEvent(new Event('online')); });
  await page.locator('.auth-gate').waitFor();
  await signIn(page);
  await row(page).first().waitFor({ timeout: 5000 });
  await topic('after-form', 'A topic after the form');
  await row(page).filter({ hasText: 'A topic after the form' }).waitFor({ timeout: 5000 });
});

test('the reader finds the open topic and discussion again after a new sign-in', async (t) => {
  const { page } = await signedIn(t, 'iPad');
  await row(page).first().waitFor();
  await post(first, 'A discussion');
  for (const place of [`#/thread/${first}`, `#/agents/thread:${first}`]) {
    await page.evaluate((to) => { location.hash = to; }, place);
    await page.locator(`[data-thread-id="${first}"]:not(.thread-row)`).filter({ visible: true }).first().waitFor();
    const address = await page.evaluate(() => location.hash);
    await endSession(page);
    await signIn(page);
    await page.locator('.auth-gate').waitFor({ state: 'detached' });
    await page.locator(`[data-thread-id="${first}"]:not(.thread-row)`).filter({ visible: true }).first().waitFor();
    assert.equal(await page.evaluate(() => location.hash), address);
  }
});

test('demo: the first sign-in after a sign-out opens the topics', async (t) => {
  const { page } = await signedIn(t, 'iPad');
  await page.goto(`${hub.origin}/mail?demo=1`);
  await settings(page);
  await page.locator('#settings-signout-btn').tap();
  await page.evaluate(() => { location.hash = '#/mail/inbox'; });
  await page.locator('#auth-password-input').fill('demo-password');
  await page.locator('.auth-submit-btn').tap();
  await page.locator('.auth-gate').waitFor({ state: 'detached', timeout: 4000 });
  await row(page).first().waitFor();
});

test('Settings shows no token, device or status of an ended session', async (t) => {
  const { page } = await signedIn(t, 'iPad');
  await settings(page);
  const tokens = page.locator('#settings-tokens-slot');
  const status = page.locator('#settings-status-slot');
  await tokens.getByText('stage').first().waitFor();
  await status.locator('.status-grid').waitFor();
  await page.context().clearCookies();
  await topic('end-settings', 'Private topic end');
  await tokens.getByText('stage').first().waitFor({ state: 'detached' });
  assert.equal(await status.locator('.status-grid').count(), 0);
  assert.match(await tokens.innerText(), /Sign in/);
});

test('the sign-in screen says why a sign-in failed, and keeps the focus in the form', async (t) => {
  const { page } = await signedIn(t, 'iPad');
  await row(page).first().waitFor();
  await endSession(page);
  assert.equal(await page.locator('.thread-row').count(), 0, 'no row of the last session stays in the page');
  const error = page.locator('.auth-gate-error');
  await page.locator('#auth-password-input').fill('wrong');
  await page.locator('.auth-submit-btn').tap();
  await error.getByText(/password/i).waitFor();
  assert.equal(await page.evaluate(() => document.activeElement.id), 'auth-password-input');
  await page.getByText('Use bearer token').tap();
  await page.getByLabel('Bearer token').fill('not-a-token');
  await page.locator('.auth-token-form button').tap();
  await error.getByText('The hub refused this token.').waitFor();
  assert.doesNotMatch(await error.innerText(), /password/i);
  await signIn(page);
  await row(page).first().waitFor();
});

test('an open menu and a new token go away when the session ends', async (t) => {
  const { page } = await signedIn(t, 'iPad');
  const made = publish('plan', { 'index.html': '<h1>Plan</h1>', 'secret-plan.txt': 'x' });
  await page.evaluate((to) => { location.hash = to; }, `#/thread/${made.thread}`);
  await page.locator('.thread-more-btn').filter({ visible: true }).tap();
  await page.getByRole('menuitem', { name: 'Copy link' }).waitFor();
  await endSession(page);
  assert.equal(await page.getByRole('menuitem').count(), 0);

  await page.locator('#auth-password-input').fill(password);
  await page.locator('.auth-submit-btn').tap();
  await page.locator('.auth-gate').waitFor({ state: 'detached' });
  await settings(page);
  await page.getByLabel('Token label').fill('short');
  await page.getByRole('button', { name: 'Create token' }).tap();
  await page.locator('.minted-token-secret').waitFor();
  await page.context().clearCookies();
  await topic('end-token', 'Private topic last');
  await page.locator('.minted-token-secret').waitFor({ state: 'detached' });
});

test('Copy says that a new token was copied only when it was', async (t) => {
  const { page } = await signedIn(t, 'iPad');
  await page.addInitScript(() => Object.defineProperty(navigator, 'clipboard', { value: undefined }));
  await page.reload();
  await settings(page);
  await page.route('**/api/tokens', (route) => (route.request().method() === 'POST'
    ? route.fulfill({ status: 201, contentType: 'application/json', body: JSON.stringify({ token: 'shown-once', id: 'x', scope: 'agent', label: 'ci' }) }) : route.continue()));
  await page.getByLabel('Token label').fill('ci');
  await page.getByRole('button', { name: 'Create token' }).tap();
  await page.locator('.minted-copy-btn').tap();
  await notice(page, 'did not allow the copy').waitFor();
  assert.equal(await page.getByText('Copied', { exact: true }).count(), 0);
  assert.equal(await page.locator('.minted-token-secret').textContent(), 'shown-once');
});

test('Settings names the way of sign-in after a token is saved and cleared', async (t) => {
  const { page } = await signedIn(t, 'iPhone');
  await settings(page);
  const section = page.locator('.settings-card', { hasText: 'Browser session token' });
  await section.getByText('Signed in with browser session.').waitFor();
  await section.locator('input').fill(hub.token);
  await section.getByRole('button', { name: 'Save' }).tap();
  await section.getByText('Manual bearer token saved in this browser.').waitFor();
  assert.equal(await page.evaluate(() => document.activeElement.textContent), 'Save', 'the focus stays in the form');
  await section.getByRole('button', { name: 'Clear' }).tap();
  await section.getByText('Signed in with browser session.').waitFor();
  assert.equal(await section.getByRole('button', { name: 'Clear' }).count(), 0);
});

test('an older answer does not replace a newer list of tokens in Settings', async (t) => {
  const { page } = await signedIn(t, 'iPad');
  await row(page).first().waitFor();
  const slow = release();
  let asked = 0;
  await page.route('**/api/tokens', async (route) => {
    asked += 1;
    const label = asked === 1 ? 'old list' : 'new list';
    if (asked === 1) await slow.held;
    await route.fulfill({ contentType: 'application/json', body: JSON.stringify([{ id: label, scope: 'agent', principal_id: label, label, created_at: 1, status: 'active' }]) });
  });
  await settings(page);
  await page.evaluate(() => { location.hash = '#/mail/inbox'; });
  await page.locator('.settings-view').waitFor({ state: 'detached' });
  await settings(page);
  await page.getByText('new list').first().waitFor();
  slow.go();
  await page.waitForTimeout(400);
  assert.equal(await page.getByText('old list').count(), 0);
});

test('the revision that the reader chose last stays when an older choice loads late', async (t) => {
  const { page } = await signedIn(t, 'iPad');
  const file = (word) => ({ 'index.html': `<!doctype html><h1>${word}</h1>` });
  const made = publish('three', file('First'));
  publish('three', file('Second'), '--update', made.id);
  publish('three', file('Third'), '--update', made.id);
  const slow = release();
  await page.route(new RegExp(`/api/artifacts/${made.id}\\?.*rev=1\\b`), async (route) => { await slow.held; await route.continue(); });
  await page.evaluate((to) => { location.hash = to; }, `#/thread/${made.thread}`);
  const heading = (word) => page.locator('iframe.stage-frame').contentFrame().getByRole('heading', { name: word });
  await heading('Third').waitFor();
  const choose = async (name) => {
    await page.locator('.thread-more-btn').filter({ visible: true }).tap();
    await page.getByRole('menuitemradio', { name }).tap();
  };
  await choose('Revision 1');
  await choose('Revision 2');
  await heading('Second').waitFor();
  slow.go();
  await page.waitForTimeout(800);
  assert.ok(await heading('Second').isVisible());
});

test('a bulk command says how many topics it did not change', async (t) => {
  const { page } = await signedIn(t, 'iPad');
  await row(page).first().waitFor();
  const ids = await row(page).evaluateAll((rows) => rows.map((r) => r.dataset.threadId));
  await page.route(`**/api/threads/${ids[0]}/command`, (route) => route.fulfill({ status: 500, contentType: 'application/json', body: '{"error":"The hub is busy."}' }));
  await page.evaluate(() => document.activeElement?.blur());
  for (const key of ['x', 'j', 'x', 's']) await page.keyboard.press(key);
  await notice(page, 'Snoozed 1 thread. 1 did not change: The hub is busy.').waitFor();
});
