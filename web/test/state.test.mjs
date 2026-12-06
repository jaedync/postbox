import test from "node:test";
import assert from "node:assert/strict";

import {
  BUCKETS,
  THEMES,
  bucketCounts,
  bucketOfThread,
  createInitialState,
  mapKeyToAction,
  reduce,
  syncDisplayOf,
  visibleThreads,
} from "../src/state.js";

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

test("initial state has closed view, calm, sync, and drawer defaults", () => {
  const s = createInitialState();
  assert.deepEqual(s.view, { tag: "Queue", bucket: "inbox" });
  assert.deepEqual(s.calm, { tag: "Hidden" });
  assert.deepEqual(s.sync, { tag: "Idle" });
  assert.equal(s.drawerOpen, false);
  assert.equal(s.theme, "system");
  assert.deepEqual(THEMES, ["system", "light", "dark"]);
  assert.deepEqual(BUCKETS, ["inbox", "working", "snoozed", "settled"]);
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

test("bucketOfThread maps every closed ThreadState phase to a GTD bucket", () => {
  assert.equal(bucketOfThread({ record: { state: { phase: "inbox" } } }), "inbox");
  assert.equal(bucketOfThread({ record: { state: { phase: "working" } } }), "working");
  assert.equal(bucketOfThread({ record: { state: { phase: "waiting_agent" } } }), "working");
  assert.equal(bucketOfThread({ record: { state: { phase: "snoozed" } } }), "snoozed");
  assert.equal(bucketOfThread({ record: { state: { phase: "settled" } } }), "settled");
});

test("bucketCounts computes exact GTD bucket totals", () => {
  const counts = bucketCounts(sampleThreads());
  assert.deepEqual(counts, { inbox: 2, working: 1, snoozed: 1, settled: 1 });
});

test("reducer transitions view, closes drawer on navigation, and clamps selectedIndex", () => {
  let s = createInitialState();
  s = reduce(s, { type: "THREADS_LOADED", threads: sampleThreads() });
  assert.equal(visibleThreads(s).length, 2);

  s = reduce(s, { type: "DRAWER_TOGGLE" });
  assert.equal(s.drawerOpen, true);

  s = reduce(s, { type: "NAVIGATE_BUCKET", bucket: "working" });
  assert.deepEqual(s.view, { tag: "Queue", bucket: "working" });
  assert.equal(s.drawerOpen, false);
  assert.equal(s.selectedIndex, 0);

  s = reduce(s, { type: "OPEN_THREAD", id: "t-3" });
  assert.deepEqual(s.view, { tag: "Thread", id: "t-3" });
  assert.equal(s.drawerOpen, false);

  s = reduce(s, { type: "CLOSE_OR_BACK" });
  assert.deepEqual(s.view, { tag: "Queue", bucket: "working" });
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

test("reducer updates thread phase via THREAD_UPDATED and returns to inbox zero cleanly", () => {
  let s = reduce(createInitialState(), { type: "THREADS_LOADED", threads: sampleThreads() });
  assert.equal(bucketCounts(s.threads).inbox, 2);

  s = reduce(s, { type: "THREAD_PHASE_CHANGED", id: "t-1", state: { phase: "settled" } });
  s = reduce(s, { type: "THREAD_PHASE_CHANGED", id: "t-2", state: { phase: "settled" } });
  assert.equal(bucketCounts(s.threads).inbox, 0);
  assert.equal(visibleThreads(s).length, 0);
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

  // Server thread summary omits embedded artifact but carries authoritative approval.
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

test("keyboard shortcut dispatcher maps j/k/Enter/c/s/e///Escape accurately", () => {
  const s = reduce(createInitialState(), { type: "THREADS_LOADED", threads: sampleThreads() });

  assert.deepEqual(mapKeyToAction(s, { key: "j" }), { type: "MOVE_SELECTION", delta: 1 });
  assert.deepEqual(mapKeyToAction(s, { key: "k" }), { type: "MOVE_SELECTION", delta: -1 });
  assert.deepEqual(mapKeyToAction(s, { key: "Enter" }), { type: "OPEN_THREAD", id: "t-1" });
  assert.deepEqual(mapKeyToAction(s, { key: "c" }), { type: "COMMAND_THREAD", id: "t-1", action: "claim" });
  assert.deepEqual(mapKeyToAction(s, { key: "s" }), { type: "COMMAND_THREAD", id: "t-1", action: "snooze" });
  assert.deepEqual(mapKeyToAction(s, { key: "e" }), { type: "COMMAND_THREAD", id: "t-1", action: "settle" });
  assert.deepEqual(mapKeyToAction(s, { key: "/" }), { type: "OPEN_SEARCH", query: "" });

  // Inside an editable field, non-Escape keys are ignored.
  assert.equal(mapKeyToAction(s, { key: "j", inEditable: true }), null);
  assert.deepEqual(mapKeyToAction(s, { key: "Escape", inEditable: true }), { type: "CLOSE_OR_BACK" });

  // Inside Thread view, c/s/e act on the open thread.
  const inThread = reduce(s, { type: "OPEN_THREAD", id: "t-2" });
  assert.deepEqual(mapKeyToAction(inThread, { key: "e" }), { type: "COMMAND_THREAD", id: "t-2", action: "settle" });
  assert.deepEqual(mapKeyToAction(inThread, { key: "Escape" }), { type: "CLOSE_OR_BACK" });
});

test("state machine stays invariant under randomized action sequences (property check)", () => {
  const validViews = new Set(["Queue", "Thread", "Search", "Settings"]);
  const validCalms = new Set(["Hidden", "Loading", "Ready", "Fallback"]);
  const validSyncs = new Set(["Idle", "Connecting", "Reconnecting", "Live", "AuthRequired", "Offline", "Error"]);
  const validThemes = new Set(["system", "light", "dark"]);
  const actions = [
    { type: "THREADS_LOADED", threads: sampleThreads() },
    { type: "NAVIGATE_BUCKET", bucket: "inbox" },
    { type: "NAVIGATE_BUCKET", bucket: "working" },
    { type: "NAVIGATE_BUCKET", bucket: "snoozed" },
    { type: "NAVIGATE_BUCKET", bucket: "settled" },
    { type: "NAVIGATE_BUCKET", bucket: "bogus" },
    { type: "MOVE_SELECTION", delta: 1 },
    { type: "MOVE_SELECTION", delta: -1 },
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
  for (let i = 0; i < 300; i++) {
    rng = (Math.imul(rng, 1664525) + 1013904223) >>> 0;
    s = reduce(s, actions[rng % actions.length]);
    assert.ok(validViews.has(s.view.tag));
    assert.ok(validCalms.has(s.calm.tag));
    assert.ok(validSyncs.has(s.sync.tag));
    assert.ok(validThemes.has(s.theme));
    assert.equal(typeof s.drawerOpen, "boolean");
    assert.ok(s.selectedIndex >= 0);
  }
});
