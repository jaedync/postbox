// The end of a session, Sign out, a failed list and an update of the UI, with touch at the iPhone and iPad sizes.
// Run: node --test web/test/session_webkit.mjs
import assert from 'node:assert/strict';
import { NEWER, gate, json, now, profiles, row, scenarios } from './session_hub.mjs';

for (const profile of profiles) {
  const scenario = scenarios(profile);

  for (const [name, act] of [
    ['Snooze', async (hub) => { await hub.openTopic('review-2'); await hub.page.locator('.thread-snooze-btn').tap(); }],
    ['Trash', async (hub) => { await hub.openTopic('review-2'); await hub.page.locator('.thread-trash-btn').tap(); }],
    ['permanent delete', async (hub) => {
      await hub.page.evaluate(() => { location.hash = '#/mail/trash'; });
      await hub.page.locator('.trash-delete-btn').first().tap();
      await hub.page.locator('.trash-confirm-purge-btn').tap();
    }],
    ['a reaction', async (hub) => {
      await hub.openTopic('review-2');
      await hub.page.locator('.reaction-trigger-btn').first().tap();
      await hub.page.locator('.reaction-picker button').first().tap();
    }],
  ]) {
    scenario(`${name} after the session ended opens the sign-in screen, without an error notice`, async (hub) => {
      hub.endsAt = /^DELETE |\/(command|trash|reactions)$/;
      await act(hub);
      await hub.page.locator(gate).waitFor();
      hub.endsAt = null;
      assert.equal(await hub.notice.isVisible(), false);
      assert.equal(await hub.page.locator('.thread-row').count(), 0);
      await hub.shot(`session-ended-${name.replaceAll(' ', '-')}`);
      await hub.signIn();
      await hub.page.locator(`${row('review-2')}, [data-thread-id="review-2"], .thread-row`).first().waitFor();
    });
  }

  scenario('a bulk Trash stops at the end of the session, and nothing runs for the next sign-in', async (hub) => {
    hub.answers.set('/api/threads/review-3/trash', () => { hub.ended = true; return json(401); });
    await hub.select('review-2', 'review-3', 'review-4');
    await hub.bulk('Trash');
    await hub.page.locator(gate).waitFor();
    assert.equal(await hub.notice.isVisible(), false);
    hub.answers.clear();
    await hub.signIn();
    await hub.page.locator(row('review-4')).waitFor();
    assert.deepEqual(hub.sentTo('/trash'), ['/api/threads/review-2/trash', '/api/threads/review-3/trash']);
  });

  scenario('a late 401 of the last sign-in does not close the new one', async (hub) => {
    const { page } = hub;
    const late = Promise.withResolvers();
    await hub.openTopic('review-2');
    hub.answers.set('/api/threads/review-2/command', async () => { await late.promise; return json(401); });
    await page.locator('.thread-snooze-btn').tap();
    hub.ended = true;
    hub.mock.emitSse('thread_updated', { thread_id: 'review-3' });
    await page.locator(gate).waitFor();
    await hub.signIn();
    await page.locator('[data-sync="live"]').first().waitFor({ state: 'attached' });
    const answered = page.waitForResponse('**/api/threads/review-2/command');
    late.resolve();
    await (await answered).finished();
    await page.waitForTimeout(300);
    assert.equal(await page.locator(gate).count(), 0);
    assert.equal(await hub.notice.isVisible(), false, 'the new sign-in has no error of the last one');
  });

  scenario('a wrong current password keeps the session', async (hub) => {
    await hub.settings();
    hub.answers.set('/api/auth/password', () => json(401, { error: 'current password is incorrect' }));
    await hub.page.locator('#pw-current-input').fill('wrong-one');
    await hub.page.locator('#pw-new-input').fill('next-secret');
    await hub.page.locator('#pw-confirm-input').fill('next-secret');
    await hub.page.getByRole('button', { name: 'Update password' }).tap();
    await hub.page.locator('#settings-pw-error').getByText('current password is incorrect').waitFor();
    await hub.page.waitForTimeout(200);
    assert.equal(await hub.page.locator('[data-sync="auth"]').count(), 0);
  });

  scenario('Sign out stays on the page until the hub confirms it', async (hub) => {
    const { page } = hub;
    await hub.settings();
    const button = page.locator('#settings-signout-btn');
    for (const fail of [() => json(503), 'lost']) {
      hub.answers.set('/api/auth/logout', fail === 'lost' ? async (route) => { await route.abort(); return null; } : fail);
      if (fail === 'lost') hub.answers.set('/api/auth/logout', (route) => new Promise(() => { void route.abort(); }));
      await button.tap();
      await hub.notice.getByText('You are still signed in').waitFor();
      assert.equal(await button.isEnabled(), true);
      assert.equal(await page.locator('[data-sync="auth"]').count(), 0);
      assert.ok(await hub.sameDocument());
      await hub.shot(`sign-out-failed-${fail === 'lost' ? 'connection' : '503'}`);
      await hub.notice.getByRole('button', { name: 'Dismiss' }).tap();
      await hub.notice.waitFor({ state: 'hidden' });
    }
    hub.answers.set('/api/auth/logout', () => { hub.ended = true; return json(200, { ok: true }); });
    await button.tap();
    await page.locator(gate).waitFor();
    assert.equal(hub.sentTo('/logout').length, 3);
  });

  scenario('a list that fails while the stream is open comes back without an event', async (hub) => {
    const { page, data } = hub;
    let lists = 0;
    hub.answers.set('/api/threads', () => { lists += 1; return lists <= 2 ? json(500, { error: 'busy' }) : null; });
    hub.mock.emitSse('thread_updated', { thread_id: 'review-3' });
    await page.locator('[data-sync="error"]').first().waitFor({ state: 'attached' });
    await hub.shot('list-error');
    data.threads.unshift({ ...data.threads.at(-1), id: 'fresh', title: 'New request', updated_at: now() + 5 });
    await page.locator(row('fresh')).waitFor({ timeout: 12_000 });
    assert.equal(lists, 3, 'one retry at a time, and none after the list is back');
    await page.waitForTimeout(500);
    assert.equal(lists, 3);
    assert.equal(await page.locator('[data-sync="error"]').count(), 0);
  });

  scenario('the sign-in screen ends the retry of a failed list', async (hub) => {
    const { page } = hub;
    let lists = 0;
    hub.answers.set('/api/threads', () => { lists += 1; return json(lists === 1 ? 500 : 401); });
    hub.mock.emitSse('thread_updated', { thread_id: 'review-3' });
    await page.locator(gate).waitFor({ timeout: 12_000 });
    await page.waitForTimeout(5000);
    assert.equal(lists, 2);
  });

  scenario('an update waits for a bulk Trash and for its Undo', async (hub) => {
    const { page } = hub;
    await hub.select('review-2', 'review-3', 'review-4');
    hub.version = NEWER;
    await hub.bulk('Trash');
    await hub.notice.getByText('Moved 3 threads to Trash.').waitFor();
    assert.equal(hub.sentTo('/trash').length, 3);
    assert.ok(await hub.sameDocument());
    // Later answers of the hub name the new version again. The Undo stays.
    hub.mock.emitSse('thread_updated', { thread_id: 'review-5' });
    await page.waitForResponse('**/api/activity');
    await page.waitForTimeout(300);
    assert.ok(await hub.sameDocument());
    await hub.shot('update-waits-for-undo');
    await hub.notice.getByRole('button', { name: 'Undo' }).tap();
    await hub.reloaded();
    assert.equal(hub.sentTo('/restore').length, 3);
    for (const id of ['review-2', 'review-3', 'review-4']) await page.locator(row(id)).waitFor();
  });

  scenario('an update that waits for a draft shows its notice one time', async (hub) => {
    const { page } = hub;
    await hub.openTopic('ask');
    await page.locator('.postbox-form textarea').first().fill('Not sent yet');
    hub.version = NEWER;
    hub.mock.emitSse('thread_updated', { thread_id: 'review-3' });
    await hub.notice.getByText('A newer Postbox UI is ready.').waitFor();
    await hub.shot('update-announced');
    await hub.openTopic('review-2');
    await page.locator('.thread-trash-btn').tap();
    await hub.notice.getByText('Moved to Trash.').waitFor();
    for (let i = 0; i < 3; i += 1) {
      const read = page.waitForResponse('**/api/activity');
      hub.mock.emitSse('peer_updated', { handle: 'reviewer-1' });
      await read;
      await page.waitForTimeout(150);
    }
    assert.match(await hub.notice.innerText(), /Moved to Trash\.[\s\S]*Undo/);
    assert.ok(await hub.sameDocument(), 'the draft can still be sent');
  });

  scenario('the error of a command stays, and the notice of an update waits for it', async (hub) => {
    const { page } = hub;
    await hub.openTopic('ask');
    await page.locator('.postbox-form textarea').first().fill('Not sent yet');
    await hub.openTopic('review-2');
    hub.answers.set('/api/threads/review-2/trash', async () => {
      // Another answer names the new version while the command runs.
      hub.version = NEWER;
      const read = page.waitForResponse('**/api/activity');
      hub.mock.emitSse('thread_updated', { thread_id: 'review-3' });
      await read;
      return json(500, { error: 'disk full' });
    });
    await page.locator('.thread-trash-btn').tap();
    await hub.notice.getByText('disk full').waitFor();
    hub.mock.emitSse('thread_updated', { thread_id: 'review-3' });
    await page.waitForResponse('**/api/activity');
    await page.waitForTimeout(300);
    assert.match(await hub.notice.innerText(), /disk full/);
    // An error that nobody dismisses gives its place to the update after a moment.
    await hub.notice.getByText('A newer Postbox UI is ready.').waitFor({ timeout: 12_000 });
  });

  scenario('the error of a refused answer stays on the page before an update', async (hub) => {
    const { page } = hub;
    await hub.tapTopic('ask');
    hub.answers.set('/api/artifacts/ask-form/answers', (route) => {
      if (route.request().method() === 'GET') return null;
      hub.version = NEWER;
      return { ...json(500, { error: 'disk full' }), headers: { 'x-postbox-ui-version': NEWER } };
    });
    await page.locator('.postbox-form').getByRole('button', { name: 'Submit' }).tap();
    await hub.notice.getByText('disk full').waitFor();
    hub.mock.emitSse('thread_updated', { thread_id: 'review-3' });
    await page.waitForResponse('**/api/activity');
    await page.waitForTimeout(300);
    assert.match(await hub.notice.innerText(), /disk full/);
    assert.ok(await hub.sameDocument());
    await hub.notice.getByRole('button', { name: 'Dismiss' }).tap();
    hub.mock.emitSse('thread_updated', { thread_id: 'review-3' });
    await hub.reloaded();
  });

  for (const [name, open, press] of [
    // A tap opens the topic, because an update waits while the page shows an opened link.
    ['a reaction', async (hub) => { await hub.tapTopic('review-2'); await hub.page.locator('.reaction-trigger-btn').first().tap(); }, '.reaction-picker button'],
    ['a reaction in Agents', async (hub) => { await hub.openConversation('review-2'); await hub.page.locator('.reaction-trigger-btn').first().tap(); }, '.reaction-picker button'],
    ['Follow', (hub) => hub.openConversation('review-2'), '.follow-topic'],
    ['a device approval', (hub) => hub.settings(), '.device-approve-btn'],
    ['a device denial', (hub) => hub.settings(), '.device-deny-btn'],
    ['a token revoke', (hub) => hub.settings(), '.token-revoke-btn'],
    ['a review of a change', (hub) => hub.openArtifact('diff', { files: [{ new_path: 'limits.toml', hunks: [{ id: 'h-1', header: '@@ -1 +1 @@', lines: [{ kind: 'add', text: 'timeout = 5' }] }] }] }), '.diff-hunk-actions .btn'],
    ['a choice in a gallery', (hub) => hub.openArtifact('gallery', { items: [{ id: 'g-1', title: 'Study', swatch: '#faf6f1' }] }), '.gallery-pick'],
  ]) {
    scenario(`the error of ${name} stays on the page before an update`, async (hub) => {
      const { page } = hub;
      hub.answers.set('/api/auth/devices', () => json(200, { devices: [{ user_code: 'ABCD-1234', label: 'laptop', scope: 'agent' }] }));
      hub.answers.set('/api/tokens', () => json(200, [{ id: 'tok-1', label: 'build-agent', scope: 'agent', principal_id: 'ci', status: 'active' }]));
      await open(hub);
      hub.refuses = /\/(reactions|follow|approve|deny|review|decide)$|\/api\/tokens\/tok-1$/;
      const button = page.locator(press).first();
      await button.tap();
      await hub.notice.getByText('disk full').waitFor();
      // The reader can press the same button again.
      if (!name.includes('reaction')) assert.equal(await button.isEnabled(), true);
      hub.mock.emitSse('thread_updated', { thread_id: 'review-3' });
      await page.waitForResponse('**/api/activity');
      assert.match(await hub.notice.innerText(), /disk full/);
      assert.ok(await hub.sameDocument());
      await hub.notice.getByRole('button', { name: 'Dismiss' }).tap();
      await hub.reloaded();
    });
  }

  scenario('the error of a token that the hub did not make stays before an update', async (hub) => {
    const { page } = hub;
    await hub.settings();
    hub.answers.set('/api/tokens', async (route) => {
      if (route.request().method() === 'GET') return null;
      await hub.announce();
      return json(500, { error: 'disk full' });
    });
    const form = page.locator('.create-token-form');
    await form.getByLabel('Token label').fill('build-agent');
    await form.getByLabel('Token label').blur();
    await form.getByRole('button', { name: 'Create token' }).tap();
    await hub.notice.getByText('disk full').waitFor();
    await page.waitForTimeout(500);
    assert.ok(await hub.sameDocument());
    assert.equal(await form.getByRole('button', { name: 'Create token' }).isEnabled(), true);
    await hub.shot('update-waits-for-token-error');
    await hub.notice.getByRole('button', { name: 'Dismiss' }).tap();
    await hub.reloaded();
  });

  scenario('an update waits for the sign-out and for its error', async (hub) => {
    const { page } = hub;
    await hub.settings();
    const button = page.locator('#settings-signout-btn');
    hub.answers.set('/api/auth/logout', async () => { await hub.announce(); return json(503); });
    await button.tap();
    await hub.notice.getByText('You are still signed in').waitFor();
    await page.waitForTimeout(500);
    assert.ok(await hub.sameDocument());
    assert.equal(await button.isEnabled(), true);
    hub.answers.set('/api/auth/logout', async () => { hub.ended = true; return json(200, { ok: true }); });
    await button.tap();
    await page.locator(gate).waitFor();
    await page.waitForURL(`${hub.mock.url}/`);
    assert.equal(hub.sentTo('/logout').length, 2);
  });

  for (const [name, end] of [
    ['Dismiss', (hub) => hub.notice.getByRole('button', { name: 'Dismiss' }).tap()],
    ['a moment', () => {}],
  ]) {
    scenario(`after the error of a reaction, ${name} brings the notice of an update without another answer`, async (hub) => {
      const { page, data } = hub;
      await hub.openTopic('ask');
      await page.locator('.postbox-form textarea').first().fill('Not sent yet');
      await hub.openTopic('review-2');
      for (const { id } of data.timelines['review-2'].messages) {
        hub.answers.set(`/api/threads/review-2/messages/${id}/reactions`, () => json(500, { error: 'disk full' }));
      }
      await page.locator('.reaction-trigger-btn').first().tap();
      await page.locator('.reaction-picker button').first().tap();
      await hub.notice.getByText('disk full').waitFor();
      await hub.announce();
      assert.match(await hub.notice.innerText(), /disk full/);
      await end(hub);
      await hub.notice.getByText('A newer Postbox UI is ready.').waitFor({ timeout: 12_000 });
      assert.ok(await hub.sameDocument());
    });
  }

  scenario('a new token stops a bulk Trash, and the notice says what did not change', async (hub) => {
    const { page } = hub;
    const slow = Promise.withResolvers();
    hub.answers.set('/api/threads/review-3/trash', async () => { await slow.promise; return null; });
    await hub.select('review-2', 'review-3', 'review-4');
    await hub.bulk('Trash');
    await hub.settings();
    await page.getByLabel('Bearer token').fill('another-token');
    await page.locator('.token-form').getByRole('button', { name: 'Save' }).tap();
    await hub.notice.getByText('Token saved.').waitFor();
    slow.resolve();
    await hub.notice.getByText('Moved 2 threads to Trash. 1 did not change: The sign-in changed.').waitFor();
    assert.ok(await hub.notice.getByRole('button', { name: 'Undo' }).isVisible());
    assert.equal(hub.sentTo('/trash').length, 2);
  });

  scenario('a draft of a request that closed on another device does not hold the update', async (hub) => {
    const { page, data } = hub;
    await hub.tapTopic('ask');
    await page.locator('.postbox-form textarea').first().fill('Too late');
    hub.version = NEWER;
    hub.mock.emitSse('thread_updated', { thread_id: 'review-3' });
    await hub.notice.getByText('A newer Postbox UI is ready.').waitFor();
    assert.ok(await hub.sameDocument());
    // The answer comes from another device.
    const ask = data.threads.find((thread) => thread.id === 'ask');
    Object.assign(ask, { artifact_server_rev: 2, delivery: { stage: 'sent', artifact_id: 'ask-form' },
      record: { state: { phase: 'waiting_agent', target: 'any' }, approval: { pending: false } } });
    data.artifacts['ask-form'].artifact.server_rev = 2;
    data.artifacts['ask-form'].answers = [{ answers: { notes: 'From the phone' }, artifact_rev: 1, created_at: now() }];
    hub.mock.emitSse('form_answered', { thread_id: 'ask', artifact_id: 'ask-form' });
    await hub.reloaded();
    await page.locator('.answer-receipt').getByText('From the phone').waitFor();
  });

  scenario('a second press on Trash while it runs sends no second request', async (hub) => {
    const { page } = hub;
    const slow = Promise.withResolvers();
    hub.answers.set('/api/threads/review-2/trash', async () => { await slow.promise; return null; });
    await hub.openTopic('review-2');
    const trash = page.locator('.thread-trash-btn');
    await trash.evaluate((button) => { button.click(); button.click(); });
    slow.resolve();
    await hub.notice.getByText('Moved to Trash.').waitFor();
    await page.waitForTimeout(200);
    assert.equal(hub.sentTo('/trash').length, 1);
    assert.match(await hub.notice.innerText(), /Moved to Trash\./);
  });

  scenario('the card for decision alerts goes with the session and comes back with a token', async (hub) => {
    const { page } = hub;
    await hub.settings();
    const card = page.getByRole('heading', { name: 'Push notifications' });
    await card.waitFor();
    hub.ended = true;
    hub.mock.emitSse('thread_updated', { thread_id: 'review-3' });
    await card.waitFor({ state: 'detached' });
    hub.ended = false;
    await page.getByLabel('Bearer token').fill('a-token');
    await page.locator('.token-form').getByRole('button', { name: 'Save' }).tap();
    await card.waitFor();
    assert.equal(await card.count(), 1);
    await hub.shot('settings-after-sign-in');
  });

  scenario('a new token in Settings ends the highlight of an agent that worked', async (hub) => {
    const { page } = hub;
    await hub.settings();
    hub.mock.emitSse('peer_activity', { actor_handle: 'reviewer-1' });
    await page.waitForResponse('**/api/activity');
    await page.getByLabel('Bearer token').fill('another-token');
    await page.locator('.token-form').getByRole('button', { name: 'Save' }).tap();
    await hub.notice.getByText('Token saved.').waitFor();
    await page.waitForTimeout(4000);
    await page.evaluate(() => { location.hash = '#/agents'; });
    await page.locator('[data-agent-handle="reviewer-1"]').first().waitFor();
    await page.waitForTimeout(300);
    assert.equal(await page.locator('.is-activity-pulse').count(), 0);
  });

  scenario('a stale thread load from an expired session neither blocks nor overwrites the next sign-in', async (hub) => {
    const { page, data } = hub;
    const artGate = Promise.withResolvers();
    const timeGate = Promise.withResolvers();
    const artAsked = Promise.withResolvers();
    const timeAsked = Promise.withResolvers();
    let artCalls = 0;
    let timeCalls = 0;

    data.threads.push({
      id: 't-race', title: 'Session race report', summary: 'Race check.', updated_at: now() + 10, message_count: 1,
      artifact_id: 'art-race', artifact_kind: 'markdown', artifact_rev: 1, artifact_server_rev: 1, participants: [],
      record: { state: { phase: 'inbox' }, approval: { pending: true } },
    });
    data.artifacts['art-race'] = {
      artifact: { id: 'art-race', title: 'Session race report', thread_id: 't-race', kind: 'markdown', current_rev: 1, server_rev: 1 },
      revision: { rev: 1, kind: 'markdown', body_text: 'Session B fresh report' },
    };
    data.timelines['t-race'] = {
      messages: [{ id: 'msg-b', author_handle: 'reviewer-1', via: 'agent', body: 'Session B fresh post', created_at: now() }],
      participants: [], events: [], reads: [],
    };
    hub.answers.set('/api/artifacts/art-race', async () => {
      artCalls += 1;
      if (artCalls === 1) {
        artAsked.resolve();
        await artGate.promise;
        return json(200, {
          artifact: { id: 'art-race', title: 'Session race report', thread_id: 't-race', kind: 'markdown', current_rev: 1, server_rev: 1 },
          revision: { rev: 1, kind: 'markdown', body_text: 'Session A stale report' },
        });
      }
      return null;
    });
    hub.answers.set('/api/threads/t-race/timeline', async () => {
      timeCalls += 1;
      if (timeCalls === 1) {
        timeAsked.resolve();
        await timeGate.promise;
        return json(200, {
          thread_id: 't-race',
          messages: [{ id: 'msg-a', author_handle: 'reviewer-1', via: 'agent', body: 'Session A stale post', created_at: now() }],
          participants: [], events: [], reads: [],
        });
      }
      return null;
    });

    hub.mock.emitSse('thread_updated', { thread_id: 't-race' });
    await page.locator(row('t-race')).waitFor();
    await hub.openTopic('t-race');
    await Promise.all([artAsked.promise, timeAsked.promise]);

    // Expire Session A while its artifact and timeline requests are still in flight.
    hub.ended = true;
    hub.mock.emitSse('thread_updated', { thread_id: 'review-3' });
    await page.locator(gate).waitFor();

    // Sign in as Session B and confirm Session B loads its own data without being blocked.
    await hub.signIn();
    await page.locator('.thread-detail[data-thread-id="t-race"] .artifact-markdown').getByText('Session B fresh report').waitFor();
    await page.locator('.thread-detail[data-thread-id="t-race"] #forum-stream').getByText('Session B fresh post').waitFor();

    // Release Session A's late responses and verify Session B's state is untouched.
    const lateArt = page.waitForResponse('**/api/artifacts/art-race');
    const lateTime = page.waitForResponse('**/api/threads/t-race/timeline');
    artGate.resolve();
    timeGate.resolve();
    await Promise.all([(await lateArt).finished(), (await lateTime).finished()]);
    await hub.drawn();
    assert.equal(await page.locator('.thread-detail[data-thread-id="t-race"]').getByText('Session B fresh report').count(), 1);
    assert.equal(await page.locator('.thread-detail[data-thread-id="t-race"]').getByText('Session A stale report').count(), 0);
    assert.equal(await page.locator('.thread-detail[data-thread-id="t-race"]').getByText('Session A stale post').count(), 0);
  });

  scenario('federation_thread_handoff and ask_failed SSE frames trigger live refreshes', async (hub) => {
    const { page, data } = hub;
    data.threads.unshift({
      id: 'fed-handoff-1', title: 'Federated handoff check', summary: 'Remote handoff.', updated_at: now() + 20, message_count: 1,
      participants: [], record: { state: { phase: 'inbox' }, approval: { pending: true } },
    });
    data.timelines['fed-handoff-1'] = { messages: [], participants: [], events: [], reads: [] };

    const activityAfterHandoff = page.waitForResponse('**/api/activity');
    hub.mock.emitSse('federation_thread_handoff', { kind: 'federation_thread_handoff', thread_id: 'fed-handoff-1' });
    await page.locator(row('fed-handoff-1')).waitFor();
    await activityAfterHandoff;

    const activityAfterFail = page.waitForResponse('**/api/activity');
    hub.mock.emitSse('ask_failed', { kind: 'ask_failed', ask_id: 'ask-99' });
    await activityAfterFail;
  });

  scenario('image pinch-zoom recovers after a third touch lifts and text Copy all catches rejected clipboard', async (hub) => {
    const { page, data } = hub;
    const samplePng = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+X2dIAAAAASUVORK5CYII=';
    data.artifacts['art-pic'] = {
      artifact: { id: 'art-pic', title: 'Pinch test', thread_id: null, kind: 'markdown', current_rev: 1, server_rev: 1, updated_at: now() },
      revision: { rev: 1, kind: 'markdown', body_text: `![Sample](${samplePng})` },
    };
    await page.evaluate(() => { location.hash = '#/artifact/art-pic'; });
    const img = page.locator('.md-figure-img').first();
    await img.waitFor();
    await img.tap();
    const viewer = page.locator('dialog.lightbox .viewer-image.is-ready');
    await viewer.waitFor();
    const afterWidth = await viewer.evaluate((node) => {
      const box = node.getBoundingClientRect();
      const send = (type, pointerId, clientX, clientY) => node.dispatchEvent(new PointerEvent(type, {
        bubbles: true, cancelable: true, pointerId, pointerType: 'touch', button: 0, clientX, clientY,
      }));
      const cx = box.left + box.width / 2;
      const cy = box.top + box.height / 2;
      send('pointerdown', 1, cx - 40, cy);
      send('pointerdown', 2, cx + 40, cy);
      send('pointerdown', 3, cx, cy + 50);
      send('pointerup', 3, cx, cy + 50);
      send('pointermove', 1, cx - 100, cy);
      send('pointerup', 1, cx - 100, cy);
      send('pointerup', 2, cx + 40, cy);
      return parseFloat(node.querySelector('.viewer-picture').style.width);
    });
    assert.ok(Number.isFinite(afterWidth) && afterWidth > 0);
    await page.locator('.lightbox-close').tap();
    await page.locator('dialog.lightbox').waitFor({ state: 'detached' });

    // Rejected clipboard writeText in textViewer Copy all.
    data.artifacts['art-txt'] = {
      artifact: { id: 'art-txt', title: 'Plain note', thread_id: null, kind: 'files', current_rev: 1, server_rev: 1, updated_at: now() },
      revision: { rev: 1, kind: 'files' },
      view: { viewer: 'text', entry: 'note.txt', base_url: '/a/txt/', total_bytes: 12, file_count: 1, files: [{ path: 'note.txt', viewer: 'text', size: 12 }] },
    };
    await page.route('**/a/txt/note.txt', (route) => route.fulfill({ status: 200, contentType: 'text/plain', body: 'hello\nworld\n' }));
    await page.evaluate(() => {
      Object.defineProperty(navigator, 'clipboard', {
        configurable: true,
        value: { writeText: () => Promise.reject(new DOMException('Denied', 'NotAllowedError')) },
      });
      location.hash = '#/artifact/art-txt';
    });
    await page.locator('.stage .code-line', { hasText: 'hello' }).waitFor();
    await page.getByRole('button', { name: 'Copy all' }).tap();
    await page.locator('.stage .tool-label', { hasText: 'Could not copy' }).waitFor();
  });

  scenario('cross-kind revision switches from HTML stage rev 2 to diff rev 1 and back', async (hub) => {
    const { page, data } = hub;
    const rev1 = {
      rev: 1, kind: 'diff',
      payload: { files: [{ new_path: 'src/fix.rs', hunks: [{ id: 'h-1', header: '@@ -1 +1 @@', lines: [{ kind: 'added', text: 'fixed_rev1()' }] }] }] },
    };
    const rev2 = { rev: 2, kind: 'html', payload: {} };
    data.artifacts['cross-art'] = {
      artifact: { id: 'cross-art', title: 'Cross kind', thread_id: null, kind: 'html', current_rev: 2, server_rev: 2, updated_at: now() },
      revision: rev2,
      view: { viewer: 'page', entry: 'index.html', base_url: '/a/cross/', total_bytes: 40, file_count: 1, files: [{ path: 'index.html', viewer: 'page', size: 40 }] },
    };
    await page.route('**/a/cross/index.html', (route) => route.fulfill({ status: 200, contentType: 'text/html', body: '<!doctype html><h1>Stage Rev 2</h1>' }));
    await page.route('**/api/artifacts/cross-art/revisions', (route) => route.fulfill(json(200, { artifact_id: 'cross-art', current_rev: 2, revisions: [rev1, rev2] })));
    hub.answers.set('/api/artifacts/cross-art', (route) => {
      const rev = new URL(route.request().url()).searchParams.get('rev');
      if (rev === '1') {
        return json(200, {
          artifact: data.artifacts['cross-art'].artifact,
          revision: rev1,
        });
      }
      return null;
    });

    await page.evaluate(() => { location.hash = '#/artifact/cross-art'; });
    await page.locator('.stage[data-viewer="page"]').waitFor();
    await page.locator('.thread-more-btn').filter({ visible: true }).tap();
    await page.getByRole('menuitemradio', { name: 'Revision 1' }).tap();
    await page.locator('.artifact-diff').getByText('src/fix.rs').waitFor();
    await page.locator('.artifact-diff').getByText('fixed_rev1()').waitFor();
    assert.equal(await page.locator('.stage').count(), 0);

    await page.locator('.thread-more-btn').filter({ visible: true }).tap();
    await page.getByRole('menuitemradio', { name: 'Revision 2, latest' }).tap();
    await page.locator('.stage[data-viewer="page"]').waitFor();
  });
}
