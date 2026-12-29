import test from "node:test";
import assert from "node:assert/strict";

import {
  RELOAD_GUARD_COOLDOWN_MS,
  RELOAD_TARGET_STORAGE_KEY,
  UI_VERSION_HEADER,
  UI_VERSION_PLACEHOLDER,
  RESULT_GRACE_MS,
  createCommandHold,
  createUiVersionController,
  isValidUiVersion,
  shouldAllowAutoReload,
  transitionUpdate,
} from "../src/ui-version.js";

function createMemoryStorage() {
  const map = new Map();
  return {
    getItem: (k) => (map.has(k) ? map.get(k) : null),
    setItem: (k, v) => map.set(k, String(v)),
    removeItem: (k) => map.delete(k),
  };
}

test("isValidUiVersion rejects placeholder, empty, and malformed values", () => {
  assert.equal(isValidUiVersion(UI_VERSION_PLACEHOLDER), false);
  assert.equal(isValidUiVersion(""), false);
  assert.equal(isValidUiVersion("short"), false);
  assert.equal(isValidUiVersion("bad version with spaces"), false);
  assert.equal(isValidUiVersion("0123456789abcdef"), true);
  assert.equal(isValidUiVersion("v0.7.1-a1b2c3d4"), true);
});

test("createUiVersionController ignores matching version and auto-reloads once on newer server version", () => {
  const storage = createMemoryStorage();
  let reloads = 0;
  let nowMs = 1_700_000_000_000;

  const ctrl = createUiVersionController({
    bootedVersion: "aaaaaaaa11111111",
    storage,
    hasDraft: () => false,
    reload: () => {
      reloads += 1;
    },
    now: () => nowMs,
  });

  assert.deepEqual(ctrl.observeServerVersion("aaaaaaaa11111111"), { action: "up_to_date" });
  assert.equal(reloads, 0);

  const res = ctrl.observeServerVersion("bbbbbbbb22222222");
  assert.equal(res.action, "reloading");
  assert.equal(reloads, 1);

  // Simulate a stale cached page booting back with the old version within the 30s cooldown:
  // the reload loop guard must defer instead of looping infinitely.
  const pendingCalls = [];
  const secondBoot = createUiVersionController({
    bootedVersion: "aaaaaaaa11111111",
    storage,
    hasDraft: () => false,
    onUpdatePending: (ver, info) => pendingCalls.push({ ver, info }),
    reload: () => {
      reloads += 1;
    },
    now: () => nowMs + 5_000,
  });

  const guarded = secondBoot.observeServerVersion("bbbbbbbb22222222");
  assert.equal(guarded.action, "deferred");
  assert.equal(guarded.reason, "loop_guarded");
  assert.equal(reloads, 1);
  assert.deepEqual(pendingCalls, [{ ver: "bbbbbbbb22222222", info: { loopGuarded: true } }]);

  // Once the cooldown expires, auto-reload is allowed again.
  const decisionAfter = shouldAllowAutoReload({
    bootedVersion: "aaaaaaaa11111111",
    serverVersion: "bbbbbbbb22222222",
    guard: { targetVersion: "bbbbbbbb22222222", at: nowMs },
    nowMs: nowMs + RELOAD_GUARD_COOLDOWN_MS + 1,
  });
  assert.equal(decisionAfter.reload, true);
});

test("createUiVersionController defers reload while user has unsaved draft and flushes once idle", () => {
  const storage = createMemoryStorage();
  let draftActive = true;
  let reloads = 0;
  const notices = [];

  const ctrl = createUiVersionController({
    bootedVersion: "11111111aaaaaaaa",
    storage,
    hasDraft: () => draftActive,
    onUpdatePending: (ver, info) => notices.push({ ver, info }),
    reload: () => {
      reloads += 1;
    },
  });

  const deferred = ctrl.observeServerVersion("22222222bbbbbbbb");
  assert.equal(deferred.action, "deferred");
  assert.equal(deferred.reason, "unsaved_draft");
  assert.equal(reloads, 0);
  assert.equal(notices.length, 1);
  assert.equal(notices[0].info.loopGuarded, false);
  assert.equal(ctrl.flushPendingIfIdle(), false);

  draftActive = false;
  assert.equal(ctrl.flushPendingIfIdle(), true);
  assert.equal(reloads, 1);
});

test("checkServerVersionNow polls /healthz header and triggers reload when newer", async () => {
  const storage = createMemoryStorage();
  let reloads = 0;
  const ctrl = createUiVersionController({
    bootedVersion: "aaaa000011112222",
    storage,
    hasDraft: () => false,
    reload: () => {
      reloads += 1;
    },
    fetchImpl: async (url) => {
      assert.equal(url, "/healthz");
      return {
        ok: true,
        headers: new Headers({ [UI_VERSION_HEADER]: "ffff999988887777" }),
        json: async () => ({ status: "ok", ui_version: "ffff999988887777" }),
      };
    },
  });

  const seen = await ctrl.checkServerVersionNow({ force: true });
  assert.equal(seen, "ffff999988887777");
  assert.equal(reloads, 1);
});

test('an automatic update waits and offers Refresh now when it cannot write its loop guard', () => {
  const store = new Map();
  const storage = { getItem: k => store.get(k) ?? null, removeItem: k => store.delete(k), setItem: () => { throw new Error('QuotaExceededError'); } };
  let reloads = 0;
  const pending = [];
  const controller = createUiVersionController({
    bootedVersion: 'aaaaaaaaaaaaaaaa', storage, hasDraft: () => false, reload: () => { reloads++; },
    onUpdatePending: (version, info) => pending.push([version, info?.loopGuarded]),
    now: () => 5000, fetchImpl: null, doc: null,
  });
  controller.observeServerVersion('bbbbbbbbbbbbbbbb');
  controller.observeServerVersion('bbbbbbbbbbbbbbbb');
  assert.equal(reloads, 0, 'no automatic reload without a loop guard');
  assert.deepEqual(pending.at(-1), ['bbbbbbbbbbbbbbbb', true]);
  controller.reloadNow();
  assert.equal(reloads, 1, 'Refresh now still reloads');
});

test('the saved navigation state mirrors the page and reports a failed write', () => {
  const store = new Map();
  let full = false;
  const storage = {
    getItem: k => store.get(k) ?? null, removeItem: k => store.delete(k),
    setItem: (k, v) => { if (full) throw new Error('QuotaExceededError'); store.set(k, v); },
  };
  let reloads = 0;
  const controller = createUiVersionController({
    bootedVersion: 'aaaaaaaaaaaaaaaa', storage, hasDraft: () => false, reload: () => { reloads++; },
    now: () => 5000, fetchImpl: null, doc: null,
  });
  assert.equal(controller.saveNavigation({ href: 'https://hub.test/#/mail/all', held: false }), true);
  assert.deepEqual(JSON.parse(store.get(RELOAD_TARGET_STORAGE_KEY)),
    { href: 'https://hub.test/#/mail/all', held: false, notice: '0000000000000', hidden: '0000000000000' });
  assert.equal(controller.saveNavigation({ href: 'https://hub.test/#/thread/', held: true }), true);
  const before = store.get(RELOAD_TARGET_STORAGE_KEY);
  // The times have a fixed width: a page that leaves can record them in full storage.
  assert.equal(controller.saveNavigation({ href: 'https://hub.test/#/thread/', held: true, notice: 1_800_000_000_123, hidden: 1_800_000_000_456 }), true);
  assert.deepEqual(JSON.parse(store.get(RELOAD_TARGET_STORAGE_KEY)),
    { href: 'https://hub.test/#/thread/', held: true, notice: '1800000000123', hidden: '1800000000456' });
  assert.equal(store.get(RELOAD_TARGET_STORAGE_KEY).length, before.length);
  full = true;
  assert.equal(controller.saveNavigation({ href: 'https://hub.test/', held: false }), false);
  assert.equal(store.has(RELOAD_TARGET_STORAGE_KEY), false, 'a failed write leaves no older state behind');
  full = false;
  controller.observeServerVersion('bbbbbbbbbbbbbbbb');
  assert.equal(reloads, 1);
  controller.observeServerVersion('bbbbbbbbbbbbbbbb');
  assert.equal(reloads, 1, 'one reload in flight');
  controller.cancelReload();
  controller.reloadNow();
  assert.equal(reloads, 2, 'after a failed reload an update can start again');
});

const BOOTED = 'aaaaaaaaaaaaaaaa';
const NEWER = 'bbbbbbbbbbbbbbbb';
const NEWEST = 'cccccccccccccccc';

/** A controller with a draft and a command that the test sets. */
function updates(options = {}) {
  const page = { draft: false, busy: false, reloads: 0, notices: [] };
  page.controller = createUiVersionController({
    bootedVersion: BOOTED, storage: createMemoryStorage(), fetchImpl: null, doc: null,
    hasDraft: () => page.draft, isBusy: () => page.busy, reload: () => { page.reloads += 1; },
    onUpdatePending: (version) => page.notices.push(version), ...options,
  });
  return page;
}

test('an update that waits for a draft gives one notice for each version', () => {
  const page = updates();
  page.draft = true;
  for (let i = 0; i < 5; i += 1) page.controller.observeServerVersion(NEWER);
  page.controller.flushPendingIfIdle();
  assert.deepEqual(page.notices, [NEWER], 'a later answer of the hub must not replace another notice, such as Undo');
  page.controller.observeServerVersion(NEWEST);
  page.controller.observeServerVersion(NEWEST);
  page.controller.observeServerVersion(NEWER);
  assert.deepEqual(page.notices, [NEWER, NEWEST]);
  assert.equal(page.reloads, 0);
});

test('a notice that the page refuses for now comes at a later answer', () => {
  let refuses = true;
  const asked = [];
  const page = updates({ onUpdatePending: (version) => { asked.push(version); return !refuses; } });
  page.draft = true;
  page.controller.observeServerVersion(NEWER);
  page.controller.observeServerVersion(NEWER);
  refuses = false;
  page.controller.observeServerVersion(NEWER);
  assert.equal(asked.length, 3);
  page.controller.observeServerVersion(NEWER);
  assert.equal(asked.length, 3);
});

test('a running command holds the update without a notice, and the update goes on after it', () => {
  const page = updates();
  page.busy = true;
  assert.deepEqual(page.controller.observeServerVersion(NEWER), { action: 'deferred', reason: 'command_running', version: NEWER });
  assert.equal(page.controller.flushPendingIfIdle(), false);
  assert.deepEqual([page.reloads, page.notices.length], [0, 0]);
  page.busy = false;
  assert.equal(page.controller.flushPendingIfIdle(), true);
  assert.equal(page.reloads, 1);
});

test('Refresh now reloads also while a command runs', () => {
  const page = updates();
  page.busy = page.draft = true;
  page.controller.observeServerVersion(NEWER);
  page.controller.reloadNow();
  assert.equal(page.reloads, 1);
});

test('the update machine has three states and leaves Reloading only after a failed reload', () => {
  const current = { tag: 'Current' };
  const announced = transitionUpdate(current, { type: 'NEWER', version: NEWER });
  assert.deepEqual(announced, { tag: 'Announced', version: NEWER });
  assert.equal(transitionUpdate(announced, { type: 'NEWER', version: NEWER }), announced);
  assert.deepEqual(transitionUpdate(announced, { type: 'SAME' }), current, 'the hub went back to the version of this page');
  const reloading = transitionUpdate(announced, { type: 'RELOAD', version: NEWER });
  assert.equal(reloading.tag, 'Reloading');
  for (const event of [{ type: 'SAME' }, { type: 'NEWER', version: NEWEST }, { type: 'RELOAD', version: NEWEST }]) {
    assert.equal(transitionUpdate(reloading, event), reloading);
  }
  assert.equal(transitionUpdate(reloading, { type: 'RELOAD_FAILED' }), announced);
  assert.equal(transitionUpdate(announced, { type: 'RELOAD_FAILED' }), announced);
  assert.throws(() => transitionUpdate(current, { type: 'OTHER' }));
});

/** The hold, the update and the notice of a page, joined as app.js joins them, with a clock that the test moves. */
function openPage() {
  const page = { draft: false, reloads: 0, notice: 'Nothing', announced: [], timers: new Map(), last: 0, now: 1 };
  /** `shows` is Error, Undo, Update or Nothing. */
  page.show = (shows) => { page.notice = shows; page.hold.noticeShown(shows === 'Update' ? 'Nothing' : shows); };
  page.hold = createCommandHold({
    onFree: () => page.updates.flushPendingIfIdle(),
    setTimer: (fn, ms) => { page.timers.set(++page.last, { fn, ms }); return page.last; },
    clearTimer: (id) => page.timers.delete(id),
  });
  page.updates = createUiVersionController({
    bootedVersion: BOOTED, storage: createMemoryStorage(), fetchImpl: null, doc: null, now: () => page.now,
    hasDraft: () => page.draft, isBusy: () => page.hold.isHeld(), reload: () => { page.reloads += 1; page.onReload?.(); },
    onUpdatePending: (version) => {
      if (page.hold.keepsUndo()) return false;
      assert.ok(!['Error', 'Undo'].includes(page.notice) || !page.timers.size, 'the reader still needs this notice');
      page.announced.push(version);
      page.show('Update');
      return true;
    },
  });
  page.expire = () => { const [[id, timer]] = page.timers; page.timers.delete(id); timer.fn(); };
  return page;
}

test('the hold ends after the last command, also when a command fails', async () => {
  let freed = 0;
  const hold = createCommandHold({ onFree: () => { freed += 1; } });
  const [first, second] = [Promise.withResolvers(), Promise.withResolvers()];
  const runs = [hold.run(() => first.promise), hold.run(() => second.promise)];
  assert.equal(hold.isHeld(), true);
  first.resolve('done');
  assert.equal(await runs[0], 'done');
  assert.deepEqual([hold.isHeld(), freed], [true, 0]);
  second.reject(new Error('refused'));
  await assert.rejects(runs[1], /refused/);
  assert.deepEqual([hold.isHeld(), freed], [false, 1]);
});

test('an update that comes during a command that fails waits for the error', async () => {
  const page = openPage();
  await page.hold.run(async () => {
    page.updates.observeServerVersion(NEWER);
    page.show('Error');
  });
  assert.deepEqual([page.notice, page.reloads], ['Error', 0]);
  page.updates.observeServerVersion(NEWER);
  assert.deepEqual([page.notice, page.reloads], ['Error', 0]);
  assert.deepEqual([...page.timers.values()].map((timer) => timer.ms), [RESULT_GRACE_MS]);
  page.expire();
  assert.equal(page.reloads, 1);
});

for (const [name, end] of [['the end of its time', (page) => page.expire()], ['Dismiss', (page) => page.show('Nothing')]]) {
  test(`an error keeps the notice of an update away until ${name}, without another answer of the hub`, () => {
    const page = openPage();
    page.draft = true;
    page.show('Error');
    page.updates.observeServerVersion(NEWER);
    assert.deepEqual([page.notice, page.announced], ['Error', []]);
    end(page);
    assert.deepEqual([page.notice, page.announced, page.reloads, page.timers.size], ['Update', [NEWER], 0, 0]);
  });

  test(`an error outside a command holds a reload until ${name}`, () => {
    const page = openPage();
    page.show('Error');
    page.updates.observeServerVersion(NEWER);
    assert.equal(page.reloads, 0);
    end(page);
    assert.equal(page.reloads, 1);
  });
}

test('only a command gives a second error more time, so errors of the page itself cannot hold an update for ever', async () => {
  const page = openPage();
  const timer = () => [...page.timers.keys()];
  page.show('Error');
  const first = timer();
  page.show('Error');
  assert.deepEqual(timer(), first);
  await page.hold.run(async () => page.show('Error'));
  assert.equal(page.timers.size, 1);
  assert.notDeepEqual(timer(), first);
});

test('an Undo holds a reload for a short time, and the notice of an update until it goes', async () => {
  const page = openPage();
  page.draft = true;
  await page.hold.run(async () => page.show('Undo'));
  page.updates.observeServerVersion(NEWER);
  page.expire();
  page.updates.observeServerVersion(NEWER);
  assert.deepEqual([page.notice, page.announced], ['Undo', []]);
  page.show('Nothing');
  assert.deepEqual([page.notice, page.announced], ['Update', [NEWER]]);

  const idle = openPage();
  await idle.hold.run(async () => idle.show('Undo'));
  idle.updates.observeServerVersion(NEWER);
  assert.equal(idle.reloads, 0);
  idle.expire();
  assert.equal(idle.reloads, 1);
});

test('in each order of answers, commands, notices and drafts, an update cuts nothing, comes one time, and does not wait without a reason', async () => {
  let seed = 23;
  const next = (limit) => { seed = (seed * 1103515245 + 12345) % 2147483648; return (seed >> 8) % limit; };
  for (let round = 0; round < 300; round += 1) {
    const page = openPage();
    const running = [];
    let cut = 0, reloading = false;
    page.onReload = () => {
      reloading = true;
      if (running.length || page.draft || page.timers.size) cut += 1;
    };
    for (let turn = 0; turn < 40; turn += 1) {
      page.now += next(20_000);
      const kind = next(10);
      if (kind < 3) page.updates.observeServerVersion([BOOTED, NEWER, NEWEST][next(3)]);
      else if (kind === 3) { const work = Promise.withResolvers(); running.push({ work, done: page.hold.run(() => work.promise) }); }
      else if (kind === 4 && running.length) {
        page.show(['Error', 'Undo', 'Nothing'][next(3)]);
        const [{ work, done }] = running.splice(next(running.length), 1);
        work.resolve();
        await done;
      } else if (kind === 5) { page.draft = !page.draft; if (!page.draft) page.updates.flushPendingIfIdle(); }
      else if (kind === 6 && page.timers.size) page.expire();
      else if (kind === 7) {
        // After a failed reload the update waits for the next answer.
        reloading = false;
        page.updates.cancelReload();
        page.updates.observeServerVersion(page.updates.getPendingVersion() ?? BOOTED);
      }
      else if (kind === 8) page.show('Error');
      else if (kind === 9) page.show('Nothing');
      assert.equal(cut, 0, `round ${round}`);
      assert.equal(new Set(page.announced).size, page.announced.length, `round ${round}`);
      assert.ok(page.timers.size <= 1);
      const waits = page.updates.getPendingVersion();
      if (waits && !reloading && !page.hold.isHeld() && !page.hold.keepsUndo()) {
        assert.ok(page.announced.includes(waits), `round ${round}: the reader knows of an update that waits`);
      }
    }
    for (const { work, done } of running) { work.resolve(); await done; }
  }
});

test('createUiVersionController boots cleanly when window.sessionStorage getter throws SecurityError', (t) => {
  const prevWindow = Object.getOwnPropertyDescriptor(globalThis, 'window');
  const blockedWindow = {};
  Object.defineProperty(blockedWindow, 'sessionStorage', {
    get() { throw new DOMException('Storage disabled', 'SecurityError'); },
    enumerable: true,
    configurable: true,
  });
  Object.defineProperty(globalThis, 'window', { value: blockedWindow, configurable: true, writable: true });
  t.after(() => {
    if (prevWindow) Object.defineProperty(globalThis, 'window', prevWindow);
    else delete globalThis.window;
  });

  const pending = [];
  let reloads = 0;
  let ctrl;
  assert.doesNotThrow(() => {
    ctrl = createUiVersionController({
      bootedVersion: BOOTED,
      hasDraft: () => false,
      onUpdatePending: (ver, info) => pending.push({ ver, info }),
      reload: () => { reloads += 1; },
      fetchImpl: null,
      doc: null,
    });
  });
  assert.equal(ctrl.saveNavigation({ href: 'https://hub.test/', held: false }), false);
  const res = ctrl.observeServerVersion(NEWER);
  assert.equal(res.action, 'deferred');
  assert.equal(res.reason, 'no_guard');
  assert.equal(reloads, 0);
  assert.deepEqual(pending, [{ ver: NEWER, info: { loopGuarded: true } }]);
});
