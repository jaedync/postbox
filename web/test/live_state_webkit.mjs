// What the page keeps while live events, answers and presses cross each other, with touch at the iPhone and iPad sizes.
// Run: node --test web/test/live_state_webkit.mjs
import assert from 'node:assert/strict';
import { bundleView } from './file_routes.mjs';
import { png } from './sample_files.mjs';
import { gate, json, now, profiles, scenarios } from './session_hub.mjs';

const card = (id) => `.card[data-artifact="${id}"]`;
const answerForm = '/api/artifacts/ask-form/answers';

/** The library of the hub, with the answers in the hands of the test. */
function libraryOf(hub, items) {
  const library = { items, asked: [], hold: null, fails: false };
  const entry = ({ id, at }) => ({ id, title: id, type: 'data', kind: 'dashboard', thread_id: null, current_rev: 1, updated_at: at, preview: [] });
  hub.answers.set('/api/library', async (route) => {
    const before = new URL(route.request().url()).searchParams.get('before');
    library.asked.push(before);
    if (library.fails) return json(500, { error: 'busy' });
    const page = before ? library.items.filter(({ at }) => at < Number(before)) : library.items.slice(0, 3);
    await library.hold?.promise;
    return json(200, { items: page.map(entry), counts: { all: library.items.length }, next: before ? null : String(page.at(-1).at) });
  });
  return library;
}

for (const profile of profiles) {
  const scenario = scenarios(profile);

  scenario('an open conversation shows a new reaction and a new read mark of another reader', async (hub) => {
    const { page, data } = hub;
    await hub.openConversation('review-2');
    const [post] = data.timelines['review-2'].messages;
    const stream = page.locator('.agent-forum-stream[data-thread-id="review-2"]');
    post.reactions = [{ emoji: '✅', count: 1, handles: ['reviewer-1'], reacted: false }];
    hub.mock.emitSse('message_reaction', { thread_id: 'review-2', message_id: post.id });
    await stream.locator('.reaction-pill', { hasText: '✅' }).waitFor();
    post.read_by = [{ handle: 'reviewer-1', via: 'agent', last_read_message_id: post.id }];
    hub.mock.emitSse('thread_read', { thread_id: 'review-2' });
    await stream.getByText('Read by reviewer-1').waitFor();
    await hub.shot('conversation-reaction-and-read-mark');
    // The mark moves with its reader.
    post.read_by = [];
    data.timelines['review-2'].reads = [];
    hub.mock.emitSse('thread_read', { thread_id: 'review-2' });
    await stream.getByText('Read by reviewer-1').waitFor({ state: 'detached' });
  });

  scenario('a burst of reactions asks for the conversation again one time at a time, and shows the last one', async (hub) => {
    const { page, data } = hub;
    await hub.openConversation('review-2');
    const [post] = data.timelines['review-2'].messages;
    const slow = Promise.withResolvers();
    let running = 0, most = 0;
    hub.answers.set('/api/threads/review-2/timeline', async () => {
      const body = structuredClone({ thread_id: 'review-2', ...data.timelines['review-2'] });
      most = Math.max(most, running += 1);
      await slow.promise;
      running -= 1;
      return json(200, body);
    });
    for (let count = 1; count <= 5; count += 1) {
      post.reactions = [{ emoji: '✅', count, handles: ['reviewer-1'], reacted: false }];
      const seen = page.waitForResponse('**/api/threads');
      hub.mock.emitSse('message_reaction', { thread_id: 'review-2', message_id: post.id });
      await seen;
    }
    slow.resolve();
    await page.locator('.agent-forum-stream .reaction-pill', { hasText: '5' }).waitFor();
    assert.equal(most, 1);
  });

  scenario('a change during a discussion request that fails still shows', async (hub) => {
    const { page, data } = hub;
    await hub.openConversation('review-2');
    const [post] = data.timelines['review-2'].messages;
    const slow = Promise.withResolvers();
    const isTimeline = (request) => new URL(request.url()).pathname === '/api/threads/review-2/timeline';
    hub.answers.set('/api/threads/review-2/timeline', async () => {
      hub.answers.delete('/api/threads/review-2/timeline');
      await slow.promise;
      return json(500, { error: 'busy' });
    });
    const asked = page.waitForRequest(isTimeline);
    hub.mock.emitSse('message_reaction', { thread_id: 'review-2', message_id: post.id });
    await asked;
    post.reactions = [{ emoji: '✅', count: 2, handles: ['reviewer-1', 'reviewer-2'], reacted: false }];
    const listed = page.waitForResponse('**/api/threads');
    await hub.emit(['message_reaction', { thread_id: 'review-2', message_id: post.id }]);
    await (await listed).finished();
    slow.resolve();
    await page.locator('.agent-forum-stream .reaction-pill', { hasText: '2' }).waitFor();
  });

  for (const [place, open] of [['Agents', (hub) => hub.openConversation('review-2')], ['Mail', (hub) => hub.tapTopic('review-2')]]) {
    scenario(`a late answer to a reaction in ${place} does not replace newer reactions`, async (hub) => {
      const { page, data } = hub;
      await open(hub);
      const posts = data.timelines['review-2'].messages, [post] = posts;
      const slow = Promise.withResolvers();
      const path = `/api/threads/review-2/messages/${post.id}/reactions`;
      const mine = { emoji: '👍', handles: ['owner'], reacted: true };
      hub.answers.set(path, async () => { await slow.promise; return json(200, { reactions: [{ ...mine, count: 1 }] }); });
      await page.locator(`[data-message-id="${post.id}"] .reaction-trigger-btn`).first().tap();
      await page.locator('.reaction-picker button').first().tap();
      // Another reader reacts too, and the page reads both before the answer to the tap comes.
      post.reactions = [{ ...mine, count: 2, handles: ['owner', 'reviewer-1'] }];
      const thread = data.threads.find(({ id }) => id === 'review-2');
      thread.updated_at = now() + 1;
      hub.mock.emitSse('message_reaction', { thread_id: 'review-2', message_id: post.id });
      const pill = page.locator(`[data-message-id="${post.id}"] .reaction-pill`, { hasText: '👍' });
      await pill.filter({ hasText: '2' }).waitFor();
      const answered = page.waitForResponse(`**${path}`);
      slow.resolve();
      await (await answered).finished();
      await hub.drawn();
      assert.match(await pill.innerText(), /2/);
    });
  }

  scenario('a late answer to a form of the last sign-in changes nothing for the next one', async (hub) => {
    const { page } = hub;
    const slow = Promise.withResolvers();
    hub.answers.set(answerForm, async (route) => {
      if (route.request().method() === 'GET') return null;
      await slow.promise;
      return json(200, { server_rev: 2, answers: { notes: 'Old' }, created_at: now() });
    });
    await hub.tapTopic('ask');
    const notes = page.locator('.postbox-form textarea').first();
    await notes.fill('Old');
    const sent = page.waitForRequest((request) => request.method() === 'POST' && request.url().endsWith(answerForm));
    await page.locator('.postbox-form').getByRole('button', { name: 'Submit' }).tap();
    await sent;
    hub.ended = true;
    // The list waits for the submit, so the request of another topic finds the end of the session.
    await page.evaluate(() => { location.hash = '#/thread/review-2'; });
    await page.locator(gate).waitFor();
    await hub.signIn();
    await hub.openTopic('ask');
    await notes.fill('New');
    const answered = page.waitForResponse(`**${answerForm}`);
    slow.resolve();
    await (await answered).finished();
    await hub.drawn();
    assert.equal(await notes.inputValue(), 'New');
    assert.equal(await page.locator('.answer-receipt').count(), 0);
  });

  scenario('a form without a topic says that the answer changed, also when the hub does not send the new one', async (hub) => {
    const { page } = hub;
    await page.evaluate(() => {
      const { timeout } = AbortSignal;
      AbortSignal.timeout = (ms) => timeout.call(AbortSignal, Math.min(ms, 1500));
    });
    await hub.openArtifact('form', { fields: [{ id: 'notes', kind: 'text', label: 'Notes' }] });
    const never = Promise.withResolvers();
    hub.answers.set('/api/artifacts/alone', () => never.promise);
    hub.answers.set('/api/artifacts/alone/answers', (route) => route.request().method() === 'GET' ? null : json(409, { error: 'conflict', server_rev: 2 }));
    await page.locator('.postbox-form textarea').first().fill('Go');
    await page.locator('.postbox-form').getByRole('button', { name: 'Submit' }).tap();
    await page.locator('.banner-error').filter({ visible: true }).waitFor();
    await hub.announce();
    await hub.notice.getByText('A newer Postbox UI is ready.').waitFor();
    hub.answers.delete('/api/artifacts/alone');
    await page.getByRole('button', { name: 'Reload form' }).tap();
    await page.locator('.postbox-form textarea').first().waitFor();
    assert.equal(await page.locator('.postbox-form textarea').first().inputValue(), 'Go', 'the draft is still there');
  });

  scenario('a discussion that the last sign-in asked for does not show to the next one', async (hub) => {
    const { page, data } = hub;
    const [post] = data.timelines['review-2'].messages;
    const path = '/api/threads/review-2/timeline';
    const slow = Promise.withResolvers();
    hub.answers.set(path, async () => {
      hub.answers.delete(path);
      const old = structuredClone({ thread_id: 'review-2', ...data.timelines['review-2'] });
      old.messages[0].reactions = [{ emoji: '👍', count: 1, handles: ['owner'], reacted_by_me: true }];
      await slow.promise;
      return json(200, old);
    });
    await page.evaluate(() => { location.hash = '#/agents'; });
    const asked = page.waitForRequest(`**${path}`);
    await page.locator('.forum-topic-row[data-convo-key="thread:review-2"]').tap();
    await asked;
    hub.ended = true;
    hub.mock.emitSse('thread_updated', { thread_id: 'review-3' });
    await page.locator(gate).waitFor();
    post.reactions = [{ emoji: '👍', count: 1, handles: ['owner'], reacted_by_me: false }];
    await hub.signIn();
    await page.evaluate(() => { location.hash = '#/agents'; });
    const topic = page.locator('.forum-topic-row[data-convo-key="thread:review-2"]').filter({ visible: true });
    const stream = page.locator('.agent-forum-stream[data-thread-id="review-2"]');
    await topic.or(stream).first().waitFor();
    if (!(await stream.isVisible())) await topic.tap();
    await stream.waitFor();
    slow.resolve();
    const pill = stream.locator('.reaction-pill', { hasText: '👍' });
    await pill.waitFor();
    assert.equal(await pill.getAttribute('aria-pressed'), 'false');
  });

  scenario('Forward onto the entries of closed views comes back to the page', async (hub) => {
    const { page } = hub;
    await hub.tapTopic('review-2');
    await page.evaluate(async () => {
      const { holdBack } = await import('/src/layers.js');
      const landed = () => new Promise((done) => addEventListener('popstate', () => setTimeout(done), { once: true }));
      const views = [holdBack(() => {}), holdBack(() => {})];
      for (const close of views.reverse()) {
        const end = landed();
        close();
        await end;
      }
      window.place = navigation.currentEntry.index;
      window.visited = [];
      addEventListener('popstate', () => window.visited.push(navigation.currentEntry.index - window.place));
      history.forward();
    });
    await page.waitForFunction(() => window.visited.length > 1 && window.visited.at(-1) === 0);
    assert.deepEqual(await page.evaluate(() => window.visited), [1, 2, 1, 0]);
    await page.locator('.thread-detail[data-thread-id="review-2"]').waitFor();
  });

  scenario('without the Navigation API, one press on Back leaves the entries of all closed views', async (hub) => {
    const { page } = hub;
    await page.addInitScript(() => Object.defineProperty(window, 'navigation', { value: undefined }));
    await page.reload();
    await hub.tapTopic('review-2');
    const address = await page.evaluate(() => location.hash);
    await page.evaluate(async () => {
      const { holdBack } = await import('/src/layers.js');
      const landed = () => new Promise((done) => addEventListener('popstate', () => setTimeout(done), { once: true }));
      let close = holdBack(() => {});
      for (let round = 0; round < 2; round += 1) {
        const closeUpper = holdBack(() => {});
        const end = landed();
        closeUpper();
        close();
        close = holdBack(() => { window.closedByBack = true; });
        await end;
      }
    });
    assert.equal(await page.evaluate(() => history.state.postboxLayers.length), 3, 'two entries of closed views stay below the open one');
    await page.goBack();
    await page.waitForFunction(() => window.closedByBack && !history.state?.postboxLayers?.length);
    assert.equal(await page.evaluate(() => location.hash), address);
    await page.locator('.thread-detail[data-thread-id="review-2"]').waitFor();
  });

  scenario('the error of a choice in a gallery stays when another choice ends after it', async (hub) => {
    const { page } = hub;
    const slow = Promise.withResolvers();
    await hub.openArtifact('gallery', { items: ['g-1', 'g-2'].map((id) => ({ id, title: id, swatch: '#faf6f1' })) });
    hub.answers.set('/api/artifacts/alone/gallery/g-1/decide', () => json(500, { error: 'disk full' }));
    hub.answers.set('/api/artifacts/alone/gallery/g-2/decide', async () => { await slow.promise; return json(200, { decision: 'picked' }); });
    const picks = page.locator('.gallery-pick');
    await picks.nth(1).tap();
    await picks.nth(0).tap();
    await hub.notice.getByText('disk full').waitFor();
    slow.resolve();
    await page.locator('.is-picked').waitFor();
    assert.match(await hub.notice.innerText(), /disk full/);
  });

  for (const [name, order] of [['the error of a token revoke stays when another revoke ends after it', ['tok-1', 'tok-2']],
    ['a new list keeps the button of a revoke that runs disabled', ['tok-2', 'tok-1']]]) {
    scenario(name, async (hub) => {
      const { page } = hub;
      const tokens = ['tok-1', 'tok-2'].map((id) => ({ id, label: id, scope: 'agent', principal_id: 'ci', status: 'active' }));
      const slow = { 'tok-1': Promise.withResolvers(), 'tok-2': Promise.withResolvers() };
      hub.answers.set('/api/tokens', () => json(200, tokens));
      hub.answers.set('/api/tokens/tok-1', async () => { await slow['tok-1'].promise; return json(500, { error: 'disk full' }); });
      hub.answers.set('/api/tokens/tok-2', async () => { await slow['tok-2'].promise; tokens[1] = { ...tokens[1], status: 'revoked' }; return json(200, {}); });
      await hub.settings();
      const revoke = (id) => page.locator('.admin-row', { hasText: id }).locator('.token-revoke-btn');
      await revoke('tok-1').tap();
      await revoke('tok-2').tap();
      for (const id of order) {
        slow[id].resolve();
        if (id === 'tok-1') await hub.notice.getByText('disk full').waitFor();
        else await revoke('tok-2').waitFor({ state: 'detached' });
        if (id === 'tok-2' && order[0] === id) assert.equal(await revoke('tok-1').isEnabled(), false, 'its command still runs');
      }
      assert.match(await hub.notice.innerText(), /disk full/);
      assert.equal(await revoke('tok-1').isEnabled(), true);
    });
  }

  scenario('Try again in the library shows that it loads, and a second tap sends nothing', async (hub) => {
    const { page } = hub;
    const library = libraryOf(hub, [{ id: 'd', at: 40 }, { id: 'c', at: 30 }, { id: 'b', at: 20 }, { id: 'a', at: 10 }]);
    const first = library.hold = Promise.withResolvers();
    await page.evaluate(() => { location.hash = '#/library'; });
    await page.locator('.library[aria-busy="true"]').waitFor();
    first.resolve();
    library.hold = null;
    await page.locator(card('a')).waitFor();
    // The next refresh fails, with four cards on screen.
    library.fails = true;
    library.items.unshift({ id: 'e', at: 50 });
    hub.mock.emitSse('artifact_updated', { artifact_id: 'e' });
    const status = page.locator('.library-status'), again = status.getByRole('button', { name: 'Try again' });
    await status.getByText('The artifacts did not load.').waitFor();
    await again.scrollIntoViewIfNeeded();
    await hub.shot('library-failed');
    const slow = library.hold = Promise.withResolvers();
    library.fails = false;
    const before = library.asked.length;
    // Two taps in one moment.
    await again.evaluate((button) => { button.click(); button.click(); });
    await status.getByText('Loading…').waitFor();
    assert.equal(await again.isVisible(), false);
    assert.equal(await page.locator('.library').getAttribute('aria-busy'), 'true');
    await hub.shot('library-loads-again');
    slow.resolve();
    await page.locator(card('e')).waitFor();
    await status.waitFor({ state: 'hidden' });
    assert.equal(library.asked.length, before + 1);
    assert.deepEqual(await page.locator('.library .card').evaluateAll((nodes) => nodes.map((node) => node.dataset.artifact)), ['e', 'd', 'c', 'b', 'a']);
  });

  scenario('another photo that arrives during a save does not take the editor away', async (hub) => {
    const { page } = hub;
    const slow = Promise.withResolvers();
    const human = (number) => ({ via: 'human', handle: 'owner', revision: `00000000-0000-7000-8000-00000000000${number}` });
    let photos = [];
    hub.answers.set('/api/profile-photos', () => json(200, photos));
    for (const number of [1, 2]) hub.answers.set(`/api/profile-photos/${human(number).revision}`, () => ({ status: 200, contentType: 'image/png', body: png(32, 32, [200, 90, 40]) }));
    hub.answers.set('/api/me/photo', async () => { await slow.promise; photos = [human(2)]; return json(200, human(2)); });
    await hub.settings();
    const editor = page.locator('#photo-settings');
    await editor.locator('input[type=file]').setInputFiles({ name: 'me.png', mimeType: 'image/png', buffer: png(300, 200, [40, 90, 200]) });
    await editor.getByRole('button', { name: 'Save photo' }).tap();
    await editor.getByText('Saving photo…').waitFor();
    // Another device saves a photo first.
    photos = [human(1)];
    const read = page.waitForResponse('**/api/profile-photos/*0001');
    hub.mock.emitSse('thread_updated', { thread_id: 'review-3' });
    await read;
    assert.equal(await editor.locator('canvas').isVisible(), true);
    assert.equal(await editor.getByText('Saving photo…').isVisible(), true);
    await hub.shot('photo-saving');
    slow.resolve();
    await editor.getByText('Photo saved.').waitFor();
    await editor.getByRole('button', { name: 'Replace photo' }).waitFor();
    await editor.getByRole('button', { name: 'Remove photo' }).waitFor();
  });

  scenario('two fast taps on Copy all show the number of lines again', async (hub) => {
    const { page, data } = hub;
    await page.evaluate(() => {
      window.copied = 0;
      Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText: async () => { window.copied += 1; } } });
    });
    const files = new Map([['notes.txt', Buffer.from('one\ntwo\nthree\n')]]);
    data.bundles = { notes: files };
    await hub.openArtifact('files', {}, { view: await bundleView('notes', files) });
    const stage = page.locator('dialog.stage'), label = stage.locator('.tool-label'), copy = stage.getByRole('button', { name: 'Copy all' });
    await label.getByText('3 lines').waitFor();
    await copy.tap();
    await label.getByText('Copied').waitFor();
    await label.getByText('3 lines').waitFor();
    // Two taps in one moment.
    await copy.evaluate((button) => { button.click(); button.click(); });
    await label.getByText('Copied').waitFor();
    assert.equal(await page.evaluate(() => window.copied), 3);
    await label.getByText('3 lines').waitFor();
  });

  scenario('full screen that opens again while the browser steps back stays open, and Back closes it', async (hub) => {
    const { page, data } = hub;
    const files = new Map([['notes.txt', Buffer.from('one\ntwo\nthree\n')]]);
    data.bundles = { notes: files };
    await hub.openArtifact('files', {}, { view: await bundleView('notes', files) });
    await page.locator('.stage .code-line').first().waitFor();
    const isFull = () => page.evaluate(() => document.querySelector('dialog.stage').matches(':modal'));
    const steps = () => page.evaluate(() => history.state?.postboxLayers?.length ?? 0);
    await page.locator('.stage-full-btn').filter({ visible: true }).tap();
    await page.waitForFunction(() => history.state?.postboxLayers?.length === 1);
    // Both presses come before the browser moves.
    await page.evaluate(() => {
      window.moves = 0;
      addEventListener('popstate', () => { window.moves += 1; });
      document.querySelector('dialog.stage').dispatchEvent(new Event('cancel', { cancelable: true }));
      document.querySelector('.stage-full-btn').click();
    });
    await page.waitForFunction(() => window.moves === 1);
    await page.waitForFunction(() => history.state?.postboxLayers?.length === 1);
    assert.equal(await isFull(), true);
    await hub.shot('full-screen-again');
    await page.goBack();
    await page.waitForFunction(() => !document.querySelector('dialog.stage').matches(':modal'));
    assert.equal(await steps(), 0);
    assert.equal(await page.evaluate(() => location.hash), '#/artifact/alone');
  });

  scenario('live events during an answer refresh the library after it', async (hub) => {
    const { page } = hub;
    const library = libraryOf(hub, [{ id: 'b', at: 20 }, { id: 'a', at: 10 }]);
    const slow = Promise.withResolvers();
    hub.answers.set(answerForm, async (route) => {
      if (route.request().method() === 'GET') return null;
      await slow.promise;
      return json(200, { server_rev: 2, answers: { notes: 'Go' }, created_at: now() });
    });
    await hub.tapTopic('ask');
    await page.locator('.postbox-form textarea').first().fill('Go');
    await page.locator('.postbox-form').getByRole('button', { name: 'Submit' }).tap();
    await page.evaluate(() => { location.hash = '#/library'; });
    await page.locator(card('b')).waitFor();
    // The end of a short list is on the screen, so the page can also ask for older items.
    const refreshes = () => library.asked.filter((before) => before === null).length;
    const before = refreshes();
    library.items.unshift({ id: 'c', at: 30 });
    await hub.emit(['artifact_updated', { artifact_id: 'c' }], ['thread_updated', { thread_id: 'review-3' }]);
    slow.resolve();
    await page.locator(card('c')).waitFor();
    assert.equal(refreshes(), before + 1, 'one refresh covers both events');
  });

  scenario('a live reaction during an in-flight timeline load retries and shows the reaction', async (hub) => {
    const { page, data } = hub;
    await page.waitForTimeout(300);
    await hub.tapTopic('review-2');
    await page.locator('.forum-post').first().waitFor();
    await page.waitForTimeout(150);
    const first = Promise.withResolvers();
    let calls = 0;
    hub.answers.set('/api/threads/review-2/timeline', async () => {
      calls += 1;
      if (calls === 1) {
        const snapshot = structuredClone(data.timelines['review-2']);
        await first.promise;
        return json(200, snapshot);
      }
      return null;
    });
    // Start a live refresh of the already-loaded thread, hold its timeline fetch, then mutate reactions mid-flight.
    const started = page.waitForRequest('**/api/threads/review-2/timeline');
    await hub.emit(['thread_updated', { thread_id: 'review-2' }]);
    await started;
    const refreshed = page.waitForResponse((res) => new URL(res.url()).pathname === '/api/threads');
    data.timelines['review-2'].messages[0].reactions = [{ emoji: '🚀', count: 1, handles: ['reviewer-1'], reacted: false }];
    await hub.emit(['message_reaction', { thread_id: 'review-2', message_id: data.timelines['review-2'].messages[0].id }]);
    await (await refreshed).finished();
    await hub.drawn();
    first.resolve();
    await page.locator('.reaction-pill', { hasText: '🚀' }).waitFor();
    assert.ok(calls >= 2, 'timeline retried after stale in-flight load');
  });

  scenario('a live event during an opening post link retries instead of reporting post unavailable', async (hub) => {
    const { page, data } = hub;
    const targetMsg = data.timelines['review-2'].messages[0];
    const first = Promise.withResolvers();
    let calls = 0;
    hub.answers.set('/api/threads/review-2/timeline', async () => {
      calls += 1;
      if (calls === 1) {
        const snapshot = structuredClone(data.timelines['review-2']);
        await first.promise;
        return json(200, snapshot);
      }
      return null;
    });
    await page.evaluate((id) => { location.hash = `#/thread/review-2/post/${id}`; }, targetMsg.id);
    await page.waitForFunction(() => location.hash.includes('/post/'));
    await page.waitForTimeout(100);
    await hub.emit(['thread_updated', { thread_id: 'review-2' }]);
    first.resolve();
    await page.locator(`.forum-post[data-message-id="${targetMsg.id}"].linked-post`).waitFor();
    assert.equal(await hub.notice.getByText('Post unavailable.').count(), 0);
    assert.ok(calls >= 2, 'opening post link retried after stale in-flight timeline load');
  });

  scenario('resync refreshes fleet peers outside Agents', async (hub) => {
    const { page } = hub;
    const peersReq = page.waitForResponse('**/api/peers');
    await hub.emit(['resync', {}]);
    await peersReq;
  });

  scenario('opening Settings within the freshness window refreshes password status', async (hub) => {
    const { page } = hub;
    // Wait for initial stream-open refresh to finish before opening Settings.
    await page.waitForTimeout(300);
    let asked = 0;
    page.on('request', (req) => { if (new URL(req.url()).pathname === '/api/auth/password/status') asked += 1; });
    await hub.settings();
    await page.waitForFunction(() => document.querySelectorAll('#settings-status-slot, #settings-tokens-slot').length > 0);
    await page.waitForTimeout(150);
    assert.ok(asked >= 1, 'opening Settings must fetch fresh password status');
  });

  scenario('removing a focused field does not leave the Agents carousel paused forever', async (hub) => {
    const { page, data } = hub;
    const idleAt = now() - 7200;
    data.peers = Array.from({ length: 12 }, (_, i) => ({
      address: `idle-${i}@bench`, name: `idle-${i}`, handle: `idle-${i}`,
      status: 'online', live: true, listening: true, last_activity_at: idleAt, model: 'm',
    }));
    await page.evaluate(() => { location.hash = '#/agents'; });
    const strip = page.locator('.fleet-strip-wrap');
    await strip.waitFor();
    await page.waitForFunction(() => document.querySelector('.fleet-strip-wrap')?.dataset.carouselPhase === 'IdleDrift');
    await page.evaluate(() => {
      const temp = document.createElement('input');
      document.body.append(temp);
      temp.focus();
      // Remove while focused without triggering focusout.
      temp.remove();
    });
    await page.waitForFunction(() => document.querySelector('.fleet-strip-wrap')?.dataset.carouselPhase === 'IdleDrift', { timeout: 3000 });
  });

  scenario('switching topics right after scrolling to the bottom flushes the read mark of the first topic', async (hub) => {
    const { page, data } = hub;
    const t2 = data.threads.find((t) => t.id === 'review-2');
    t2.unread_for_human = true;
    // Add enough messages so the stream must scroll to reach the newest post.
    const base = data.timelines['review-2'].messages[0];
    data.timelines['review-2'].messages = Array.from({ length: 30 }, (_, i) => ({
      ...base, id: `m-scroll-${i}`, body: `Scrollable message ${i} with enough text to wrap on a narrow phone viewport.`, created_at: now() - 60 + i,
    }));
    t2.message_count = 30;
    await hub.tapTopic('review-2');
    await page.locator('.forum-post[data-message-id="m-scroll-29"]').waitFor();
    // Scroll #forum-stream up into older posts so a new post arriving at the bottom stays off-screen and unread.
    await page.evaluate(() => {
      const stream = document.querySelector('#forum-stream');
      stream.scrollTop = 0;
      stream.dispatchEvent(new Event('scroll', { bubbles: false }));
    });
    await page.waitForTimeout(150);
    data.timelines['review-2'].messages.push({
      ...base, id: 'm-scroll-30', body: 'Newest unread message', created_at: now() + 2,
    });
    t2.message_count = 31;
    t2.updated_at = now() + 2;
    await hub.emit(['thread_reply', { thread_id: 'review-2' }]);
    await page.locator('.forum-post[data-message-id="m-scroll-30"]').waitFor();
    const readBodies = [];
    page.on('request', (req) => {
      if (req.method() === 'POST' && new URL(req.url()).pathname === '/api/threads/review-2/read') {
        readBodies.push(req.postDataJSON?.() ?? null);
      }
    });
    await page.evaluate(() => {
      const stream = document.querySelector('#forum-stream');
      stream.scrollTop = stream.scrollHeight;
      stream.dispatchEvent(new Event('scroll', { bubbles: false }));
      // Switch away immediately before the 90 ms readingRest timer fires.
      location.hash = '#/settings';
    });
    await page.locator('#settings-signout-btn').waitFor();
    await page.waitForTimeout(150);
    assert.ok(readBodies.some((body) => body?.last_read_message_id === 'm-scroll-30'), `expected read flush for m-scroll-30, got ${JSON.stringify(readBodies)}`);
  });
}
