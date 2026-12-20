import test from "node:test";
import assert from "node:assert/strict";

import {
  RELOAD_GUARD_COOLDOWN_MS,
  RELOAD_TARGET_STORAGE_KEY,
  UI_VERSION_HEADER,
  UI_VERSION_PLACEHOLDER,
  createUiVersionController,
  isValidUiVersion,
  shouldAllowAutoReload,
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
