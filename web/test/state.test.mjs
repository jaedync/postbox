import test from "node:test";
import assert from "node:assert/strict";

import {
  BUCKETS,
  DEFAULT_LIST_WIDTH,
  MAX_LIST_WIDTH,
  MIN_LIST_WIDTH,
  THEMES,
  activeThreadOf,
  bucketCounts,
  bucketOfThread,
  clampListWidth,
  createInitialState,
  mapKeyToAction,
  reduce,
  syncDisplayOf,
  visibleThreads,
} from "../src/state.js";
import { createKeyGuard } from "../src/tap-guard.js";
import { filterPaletteEntries, fuzzyScore } from "../src/palette.js";

function sampleThreads() {
  return [
    {
      id: "t-1",
      slug: "release-check",
      title: "Release v0.2 checklist",
      record: { state: { phase: "inbox" }, approval: { pending: true, approved_by: null } },
      updated_at: 300,
    },
    {
      id: "t-2",
      slug: "latency-audit",
      title: "Storage latency audit",
      record: { state: { phase: "inbox" }, approval: { pending: false, approved_by: null } },
      updated_at: 200,
    },
    {
      id: "t-3",
      slug: "icon-study",
      title: "Icon set study",
      record: { state: { phase: "working", owner: "design-agent", lease_until: 900 }, approval: { pending: false, approved_by: null } },
      updated_at: 250,
    },
    {
      id: "t-4",
      slug: "weekly-kpi",
      title: "Cluster throughput snapshot",
      record: { state: { phase: "snoozed", wake_at: 1200 }, approval: { pending: false, approved_by: null } },
      updated_at: 150,
    },
    {
      id: "t-5",
      slug: "schema-v3",
      title: "Schema migration verification",
      record: { state: { phase: "settled" }, approval: { pending: false, approved_by: "human" } },
      updated_at: 100,
    },
  ];
}

function sampleTrash() {
  return [
    {
      id: "t-trash-1",
      slug: "old-draft",
      title: "Retired draft report",
      record: { state: { phase: "settled" }, approval: { pending: false, approved_by: null } },
      updated_at: 50,
      trashed_at: 1000,
      purge_at: 1000 + 86400 * 30,
      trashed_by: "owner",
    },
  ];
}

test("initial state has closed view, calm, sync, palette, bulk, and split-pane defaults", () => {
  const s = createInitialState();
  assert.deepEqual(s.view, { tag: "Queue", bucket: "inbox" });
  assert.deepEqual(s.calm, { tag: "Hidden" });
  assert.deepEqual(s.sync, { tag: "Idle" });
  assert.deepEqual(s.palette, { tag: "Closed" });
  assert.equal(s.drawerOpen, false);
  assert.equal(s.theme, "system");
  assert.equal(s.activeThreadId, null);
  assert.deepEqual(s.selectedIds, []);
  assert.deepEqual(s.trashedThreads, []);
  assert.equal(s.listWidth, DEFAULT_LIST_WIDTH);
  assert.deepEqual(THEMES, ["system", "light", "dark"]);
  assert.deepEqual(BUCKETS, ["inbox", "all", "working", "waiting_agent", "snoozed", "settled", "trash"]);
});

test("clampListWidth constrains split-pane width to [260, 520]", () => {
  assert.equal(MIN_LIST_WIDTH, 260);
  assert.equal(MAX_LIST_WIDTH, 520);
  assert.equal(clampListWidth(100), 260);
  assert.equal(clampListWidth(360), 360);
  assert.equal(clampListWidth(900), 520);
  assert.equal(clampListWidth("bad"), DEFAULT_LIST_WIDTH);

  let s = createInitialState();
  s = reduce(s, { type: "SET_LIST_WIDTH", width: 420 });
  assert.equal(s.listWidth, 420);
  s = reduce(s, { type: "SET_LIST_WIDTH", width: 50 });
  assert.equal(s.listWidth, 260);
});

test("reducer switches theme cleanly and ignores invalid values", () => {
  let s = createInitialState();
  assert.equal(s.theme, "system");
  s = reduce(s, { type: "SET_THEME", theme: "dark" });
  assert.equal(s.theme, "dark");
  s = reduce(s, { type: "SET_THEME", theme: "neon" });
  assert.equal(s.theme, "dark");
  s = reduce(s, { type: "SET_THEME", theme: "light" });
  assert.equal(s.theme, "light");
});

test("bucketOfThread maps every closed ThreadState phase and trashed threads to a bucket", () => {
  assert.equal(bucketOfThread({ record: { state: { phase: "inbox" } } }), "inbox");
  assert.equal(bucketOfThread({ record: { state: { phase: "working" } } }), "working");
  assert.equal(bucketOfThread({ record: { state: { phase: "waiting_agent" } } }), "waiting_agent");
  assert.equal(bucketOfThread({ record: { state: { phase: "snoozed" } } }), "snoozed");
  assert.equal(bucketOfThread({ record: { state: { phase: "settled" } } }), "settled");
  assert.equal(bucketOfThread({ trashed_at: 1234, record: { state: { phase: "inbox" } } }), "trash");
});

test("bucketCounts computes exact Human/Agent split and Trash bucket totals", () => {
  const counts = bucketCounts(sampleThreads(), sampleTrash());
  assert.deepEqual(counts, { inbox: 2, all: 5, working: 1, waiting_agent: 0, snoozed: 1, settled: 1, trash: 1 });
});

test("split-pane activeThreadId tracks selection on load, j/k navigation, and bucket switch", () => {
  let s = createInitialState();
  s = reduce(s, { type: "THREADS_LOADED", threads: sampleThreads() });
  assert.equal(visibleThreads(s).length, 2);
  assert.equal(s.activeThreadId, "t-1");
  assert.equal(activeThreadOf(s)?.id, "t-1");

  s = reduce(s, { type: "MOVE_SELECTION", delta: 1 });
  assert.equal(s.selectedIndex, 1);
  assert.equal(s.activeThreadId, "t-2");
  assert.equal(activeThreadOf(s)?.id, "t-2");

  s = reduce(s, { type: "NAVIGATE_BUCKET", bucket: "working" });
  assert.deepEqual(s.view, { tag: "Queue", bucket: "working" });
  assert.equal(s.selectedIndex, 0);
  assert.equal(s.activeThreadId, "t-3");
});

test("reducer transitions view, closes drawer on navigation, and preserves split selection", () => {
  let s = createInitialState();
  s = reduce(s, { type: "THREADS_LOADED", threads: sampleThreads() });

  s = reduce(s, { type: "DRAWER_TOGGLE" });
  assert.equal(s.drawerOpen, true);

  s = reduce(s, { type: "NAVIGATE_BUCKET", bucket: "working" });
  assert.deepEqual(s.view, { tag: "Queue", bucket: "working" });
  assert.equal(s.drawerOpen, false);
  assert.equal(s.selectedIndex, 0);

  s = reduce(s, { type: "OPEN_THREAD", id: "t-3" });
  assert.deepEqual(s.view, { tag: "Thread", id: "t-3" });
  assert.equal(s.activeThreadId, "t-3");
  assert.equal(s.drawerOpen, false);

  s = reduce(s, { type: "CLOSE_OR_BACK" });
  assert.deepEqual(s.view, { tag: "Queue", bucket: "working" });
});

test("bulk selection toggles, selects all, clears on Escape or bucket switch", () => {
  let s = reduce(createInitialState(), { type: "THREADS_LOADED", threads: sampleThreads() });
  s = reduce(s, { type: "BULK_TOGGLE", id: "t-1" });
  assert.deepEqual(s.selectedIds, ["t-1"]);

  s = reduce(s, { type: "BULK_TOGGLE", id: "t-2" });
  assert.deepEqual(s.selectedIds, ["t-1", "t-2"]);

  s = reduce(s, { type: "BULK_TOGGLE", id: "t-1" });
  assert.deepEqual(s.selectedIds, ["t-2"]);

  s = reduce(s, { type: "BULK_SELECT_ALL" });
  assert.deepEqual(s.selectedIds, ["t-1", "t-2"]);

  // Escape clears bulk selection before leaving Queue
  assert.deepEqual(mapKeyToAction(s, { key: "Escape" }), { type: "BULK_CLEAR" });
  s = reduce(s, { type: "BULK_CLEAR" });
  assert.deepEqual(s.selectedIds, []);

  s = reduce(s, { type: "BULK_TOGGLE", id: "t-1" });
  s = reduce(s, { type: "NAVIGATE_BUCKET", bucket: "working" });
  assert.deepEqual(s.selectedIds, []);
});

test("trash, restore, and purge transitions update active and trashed lists cleanly", () => {
  let s = reduce(createInitialState(), { type: "THREADS_LOADED", threads: sampleThreads() });
  s = reduce(s, { type: "TRASH_LOADED", threads: sampleTrash() });
  assert.equal(bucketCounts(s.threads, s.trashedThreads).inbox, 2);
  assert.equal(bucketCounts(s.threads, s.trashedThreads).trash, 1);

  s = reduce(s, {
    type: "THREAD_TRASHED",
    id: "t-1",
    trashed_at: 2000,
    purge_at: 2000 + 86400 * 30,
    trashed_by: "owner",
  });
  assert.equal(bucketCounts(s.threads, s.trashedThreads).inbox, 1);
  assert.equal(bucketCounts(s.threads, s.trashedThreads).trash, 2);
  assert.equal(s.activeThreadId, "t-2");

  // View trash bucket
  s = reduce(s, { type: "NAVIGATE_BUCKET", bucket: "trash" });
  const trashVisible = visibleThreads(s);
  assert.equal(trashVisible.length, 2);
  assert.equal(trashVisible[0].id, "t-1");

  // Restore t-1 back to inbox
  s = reduce(s, { type: "THREAD_RESTORED", id: "t-1" });
  assert.equal(bucketCounts(s.threads, s.trashedThreads).inbox, 2);
  assert.equal(bucketCounts(s.threads, s.trashedThreads).trash, 1);

  // Permanently purge t-trash-1
  s = reduce(s, { type: "THREAD_PURGED", id: "t-trash-1" });
  assert.equal(bucketCounts(s.threads, s.trashedThreads).trash, 0);
  assert.equal(visibleThreads(s).length, 0);
});

test("notice state supports undo metadata for safe trash restore", () => {
  let s = createInitialState();
  s = reduce(s, {
    type: "NOTICE_INFO",
    text: "Moved to Trash.",
    undo: { kind: "restore_threads", ids: ["t-1"] },
  });
  assert.equal(s.notice.tag, "Info");
  assert.equal(s.notice.text, "Moved to Trash.");
  assert.deepEqual(s.notice.undo, { kind: "restore_threads", ids: ["t-1"] });

  s = reduce(s, { type: "NOTICE_CLEAR" });
  assert.deepEqual(s.notice, { tag: "None" });
});

test("reducer ignores invalid bucket values instead of entering open string state", () => {
  const s0 = createInitialState();
  const s1 = reduce(s0, { type: "NAVIGATE_BUCKET", bucket: "archive" });
  assert.deepEqual(s1.view, { tag: "Queue", bucket: "inbox" });
});

test("reducer handles calm watercolor lifecycle transitions cleanly", () => {
  const painting = { id: "aic-114047", title: "Sunrise, Conway Castle" };
  let s = createInitialState();
  s = reduce(s, { type: "CALM_LOADING", painting });
  assert.deepEqual(s.calm, { tag: "Loading", painting });

  s = reduce(s, { type: "CALM_READY", painting });
  assert.deepEqual(s.calm, { tag: "Ready", painting });

  s = reduce(s, { type: "CALM_FALLBACK", painting });
  assert.deepEqual(s.calm, { tag: "Fallback", painting });

  s = reduce(s, { type: "CALM_HIDE" });
  assert.deepEqual(s.calm, { tag: "Hidden" });
});

test("reducer handles sync lifecycle transitions (Idle -> Connecting -> Live -> Offline -> Reconnecting)", () => {
  let s = createInitialState();
  assert.equal(syncDisplayOf(s.sync).visible, false);

  s = reduce(s, { type: "SYNC_CONNECTING" });
  assert.deepEqual(s.sync, { tag: "Connecting" });
  assert.equal(syncDisplayOf(s.sync).visible, false);

  s = reduce(s, { type: "SYNC_LIVE", cursor: 42 });
  assert.deepEqual(s.sync, { tag: "Live", cursor: 42 });
  assert.equal(syncDisplayOf(s.sync).visible, false);
  assert.equal(syncDisplayOf(s.sync).attr, "live");

  s = reduce(s, { type: "SYNC_AUTH_REQUIRED" });
  assert.deepEqual(s.sync, { tag: "AuthRequired" });
  assert.equal(syncDisplayOf(s.sync).visible, true);
  assert.equal(syncDisplayOf(s.sync).attr, "auth");
  assert.equal(syncDisplayOf(s.sync).text, "Sign in required");

  s = reduce(s, { type: "SYNC_OFFLINE", error: "connection lost" });
  assert.deepEqual(s.sync, { tag: "Offline", error: "connection lost" });
  assert.equal(syncDisplayOf(s.sync).visible, true);
  assert.match(syncDisplayOf(s.sync).text, /Offline/i);

  s = reduce(s, { type: "SYNC_CONNECTING" });
  assert.deepEqual(s.sync, { tag: "Reconnecting" });
  assert.equal(syncDisplayOf(s.sync).visible, true);
  assert.equal(syncDisplayOf(s.sync).text, "Reconnecting...");

  s = reduce(s, { type: "SYNC_ERROR", error: "auth expired" });
  assert.deepEqual(s.sync, { tag: "Error", error: "auth expired" });
  assert.equal(syncDisplayOf(s.sync).visible, true);
  assert.match(syncDisplayOf(s.sync).text, /auth expired/);
});

test("reducer updates thread phase via THREAD_PHASE_CHANGED and returns to inbox zero cleanly", () => {
  let s = reduce(createInitialState(), { type: "THREADS_LOADED", threads: sampleThreads() });
  assert.equal(bucketCounts(s.threads).inbox, 2);

  s = reduce(s, { type: "THREAD_PHASE_CHANGED", id: "t-1", state: { phase: "settled" } });
  s = reduce(s, { type: "THREAD_PHASE_CHANGED", id: "t-2", state: { phase: "settled" } });
  assert.equal(bucketCounts(s.threads).inbox, 0);
  assert.equal(visibleThreads(s).length, 0);
  assert.equal(s.activeThreadId, null);
});

test("THREADS_LOADED preserves loaded artifact while adopting server approval state", () => {
  let s = createInitialState();
  s = reduce(s, {
    type: "THREAD_UPSERT",
    thread: {
      id: "t-1",
      slug: "release-check",
      title: "Release v0.2 checklist",
      artifact_id: "art-1",
      artifact: { id: "art-1", kind: "form", server_rev: 1, fields: [] },
      record: { state: { phase: "inbox" }, approval: { pending: true, approved_by: null } },
      updated_at: 300,
    },
  });

  s = reduce(s, {
    type: "THREADS_LOADED",
    threads: [
      {
        id: "t-1",
        slug: "release-check",
        title: "Release v0.2 checklist",
        record: { state: { phase: "inbox" }, approval: { pending: false, approved_by: "human" } },
        updated_at: 310,
      },
    ],
  });

  assert.equal(s.threads[0].artifact_id, "art-1");
  assert.equal(s.threads[0].artifact.id, "art-1");
  assert.equal(s.threads[0].record.approval.approved_by, "human");
});

test("keyboard shortcut dispatcher maps Cmd+K, j/k/x/Delete/Enter/c/s/e///Escape accurately", () => {
  const s = reduce(createInitialState(), { type: "THREADS_LOADED", threads: sampleThreads() });

  assert.deepEqual(mapKeyToAction(s, { key: "k", metaKey: true }), { type: "PALETTE_TOGGLE" });
  assert.deepEqual(mapKeyToAction(s, { key: "K", ctrlKey: true }), { type: "PALETTE_TOGGLE" });
  assert.deepEqual(mapKeyToAction(s, { key: "j" }), { type: "MOVE_SELECTION", delta: 1 });
  assert.deepEqual(mapKeyToAction(s, { key: "k" }), { type: "MOVE_SELECTION", delta: -1 });
  assert.deepEqual(mapKeyToAction(s, { key: "x" }), { type: "BULK_TOGGLE", id: "t-1" });
  assert.deepEqual(mapKeyToAction(s, { key: "Delete" }), { type: "TRASH_REQUEST", id: "t-1" });
  assert.deepEqual(mapKeyToAction(s, { key: "Backspace" }), { type: "TRASH_REQUEST", id: "t-1" });
  assert.deepEqual(mapKeyToAction(s, { key: "Enter" }), { type: "OPEN_THREAD", id: "t-1" });
  assert.deepEqual(mapKeyToAction(s, { key: "c" }), { type: "COMPOSER_OPEN" });
  assert.deepEqual(mapKeyToAction(s, { key: "s" }), { type: "COMMAND_THREAD", id: "t-1", action: "snooze" });
  assert.deepEqual(mapKeyToAction(s, { key: "e" }), { type: "COMMAND_THREAD", id: "t-1", action: "settle" });
  assert.deepEqual(mapKeyToAction(s, { key: "/" }), { type: "OPEN_SEARCH", query: "" });

  // Inside an editable field, non-Escape / non-Cmd+K keys are ignored.
  assert.equal(mapKeyToAction(s, { key: "j", inEditable: true }), null);
  assert.equal(mapKeyToAction(s, { key: "Delete", inEditable: true }), null);
  assert.deepEqual(mapKeyToAction(s, { key: "Escape", inEditable: true }), { type: "CLOSE_OR_BACK" });
  assert.deepEqual(mapKeyToAction(s, { key: "k", metaKey: true, inEditable: true }), { type: "PALETTE_TOGGLE" });

  // Inside Trash bucket, Delete shortcut does not re-trash.
  const inTrash = reduce(s, { type: "NAVIGATE_BUCKET", bucket: "trash" });
  assert.equal(mapKeyToAction(inTrash, { key: "Delete" }), null);

  // When Palette is open, Escape closes it and other non-Cmd+K keys return null.
  const withPalette = reduce(s, { type: "PALETTE_OPEN" });
  assert.deepEqual(mapKeyToAction(withPalette, { key: "Escape" }), { type: "PALETTE_CLOSE" });
  assert.equal(mapKeyToAction(withPalette, { key: "j" }), null);

  // Inside Thread view, c/s/e/Delete act on the open thread.
  const inThread = reduce(s, { type: "OPEN_THREAD", id: "t-2" });
  assert.deepEqual(mapKeyToAction(inThread, { key: "e" }), { type: "COMMAND_THREAD", id: "t-2", action: "settle" });
  assert.deepEqual(mapKeyToAction(inThread, { key: "Delete" }), { type: "TRASH_REQUEST", id: "t-2" });
  assert.deepEqual(mapKeyToAction(inThread, { key: "Escape" }), { type: "CLOSE_OR_BACK" });
});

test("tap-guard blocks destructive shortcuts during typing bursts and key repeat, allows deliberate press", () => {
  let clock = 10000;
  const guard = createKeyGuard({ now: () => clock });

  // Deliberate single press with no recent typing burst is allowed.
  assert.equal(guard.canRunDestructive({ repeat: false }).allowed, true);

  // Held-down key repeat is always blocked.
  const rep = guard.canRunDestructive({ repeat: true });
  assert.equal(rep.allowed, false);
  assert.equal(rep.reason, "key_repeat");

  // Rapid typing burst blocks destructive shortcut within 2 seconds.
  guard.recordKey("a", { inEditable: false });
  clock += 80;
  guard.recordKey("b", { inEditable: false });
  clock += 80;
  guard.recordKey("c", { inEditable: false });
  clock += 300;
  const blocked = guard.canRunDestructive({ repeat: false });
  assert.equal(blocked.allowed, false);
  assert.equal(blocked.reason, "typing_burst");

  // After 2 seconds calm, deliberate press is allowed again.
  clock += 2100;
  assert.equal(guard.canRunDestructive({ repeat: false }).allowed, true);

  // Typing inside an editable input also sets the 2 s guard window.
  guard.recordKey("x", { inEditable: true });
  clock += 500;
  assert.equal(guard.canRunDestructive({ repeat: false }).allowed, false);
  clock += 1600;
  assert.equal(guard.canRunDestructive({ repeat: false }).allowed, true);
});

test("palette fuzzyScore and filterPaletteEntries rank buckets, actions, and threads cleanly", () => {
  assert.ok(fuzzyScore("Move to Trash", "trash") > 0);
  assert.ok(fuzzyScore("Theme: Dark", "tdrk") > 0);
  assert.equal(fuzzyScore("Inbox", "zzz"), 0);

  const commands = [
    { id: "bucket-inbox", group: "Queues", title: "Inbox", run: () => {} },
    { id: "bucket-trash", group: "Queues", title: "Trash", run: () => {} },
    { id: "act-trash", group: "Actions", title: "Move to Trash", keywords: "delete remove", run: () => {} },
    { id: "theme-dark", group: "Appearance", title: "Theme: Dark", run: () => {} },
  ];
  const threads = sampleThreads();

  const defaultGroups = filterPaletteEntries(commands, threads, "");
  assert.ok(defaultGroups.some((g) => g.group === "Queues"));
  assert.ok(defaultGroups.some((g) => g.group === "Threads"));

  const trashSearch = filterPaletteEntries(commands, threads, "trash");
  const flatTitles = trashSearch.flatMap((g) => g.items.map((it) => it.title));
  assert.ok(flatTitles.includes("Trash"));
  assert.ok(flatTitles.includes("Move to Trash"));

  const threadSearch = filterPaletteEntries(commands, threads, "latency");
  const threadFlat = threadSearch.flatMap((g) => g.items.map((it) => it.title));
  assert.ok(threadFlat.includes("Storage latency audit"));
});

test("state machine stays invariant under randomized action sequences (property check)", () => {
  const validViews = new Set(["Queue", "Thread", "Search", "Settings"]);
  const validCalms = new Set(["Hidden", "Loading", "Ready", "Fallback"]);
  const validSyncs = new Set(["Idle", "Connecting", "Reconnecting", "Live", "AuthRequired", "Offline", "Error"]);
  const validThemes = new Set(["system", "light", "dark"]);
  const validPalettes = new Set(["Closed", "Open"]);
  const actions = [
    { type: "THREADS_LOADED", threads: sampleThreads() },
    { type: "TRASH_LOADED", threads: sampleTrash() },
    { type: "NAVIGATE_BUCKET", bucket: "inbox" },
    { type: "NAVIGATE_BUCKET", bucket: "working" },
    { type: "NAVIGATE_BUCKET", bucket: "snoozed" },
    { type: "NAVIGATE_BUCKET", bucket: "settled" },
    { type: "NAVIGATE_BUCKET", bucket: "trash" },
    { type: "NAVIGATE_BUCKET", bucket: "bogus" },
    { type: "MOVE_SELECTION", delta: 1 },
    { type: "MOVE_SELECTION", delta: -1 },
    { type: "BULK_TOGGLE", id: "t-1" },
    { type: "BULK_SELECT_ALL" },
    { type: "BULK_CLEAR" },
    { type: "THREAD_TRASHED", id: "t-1", trashed_at: 2000, purge_at: 2000 + 86400 * 30 },
    { type: "THREAD_RESTORED", id: "t-1" },
    { type: "THREAD_PURGED", id: "t-trash-1" },
    { type: "SET_LIST_WIDTH", width: 200 },
    { type: "SET_LIST_WIDTH", width: 410 },
    { type: "SET_LIST_WIDTH", width: 800 },
    { type: "PALETTE_OPEN" },
    { type: "PALETTE_CLOSE" },
    { type: "PALETTE_TOGGLE" },
    { type: "OPEN_THREAD", id: "t-1" },
    { type: "OPEN_SEARCH", query: "audit" },
    { type: "OPEN_SETTINGS" },
    { type: "SET_THEME", theme: "dark" },
    { type: "SET_THEME", theme: "light" },
    { type: "SET_THEME", theme: "invalid" },
    { type: "DRAWER_TOGGLE" },
    { type: "CLOSE_OR_BACK" },
    { type: "SYNC_CONNECTING" },
    { type: "SYNC_RECONNECTING" },
    { type: "SYNC_LIVE", cursor: 7 },
    { type: "SYNC_AUTH_REQUIRED" },
    { type: "SYNC_OFFLINE", error: "timeout" },
    { type: "SYNC_ERROR", error: "denied" },
    { type: "CALM_LOADING", painting: { id: "p-1" } },
    { type: "CALM_READY", painting: { id: "p-1" } },
    { type: "CALM_FALLBACK", painting: { id: "p-1" } },
    { type: "CALM_HIDE" },
  ];

  let s = createInitialState();
  let rng = 0x5eed1234;
  for (let i = 0; i < 400; i++) {
    rng = (Math.imul(rng, 1664525) + 1013904223) >>> 0;
    s = reduce(s, actions[rng % actions.length]);
    assert.ok(validViews.has(s.view.tag));
    assert.ok(validCalms.has(s.calm.tag));
    assert.ok(validSyncs.has(s.sync.tag));
    assert.ok(validThemes.has(s.theme));
    assert.ok(validPalettes.has(s.palette.tag));
    assert.equal(typeof s.drawerOpen, "boolean");
    assert.ok(s.selectedIndex >= 0);
    assert.ok(s.listWidth >= MIN_LIST_WIDTH && s.listWidth <= MAX_LIST_WIDTH);
    assert.ok(Array.isArray(s.selectedIds));
  }
});
