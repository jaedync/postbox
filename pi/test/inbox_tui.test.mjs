import test from "node:test";
import assert from "node:assert/strict";

import {
  BUCKETS,
  SNOOZE_PRESETS,
  bucketForPhase,
  createInboxTuiState,
  normalizeTerminalKey,
  openInboxOverlay,
  reduceInboxTui,
  renderInboxTui,
} from "../src/inbox_tui.mjs";

function sampleThreads() {
  return [
    {
      id: "t-1",
      slug: "deploy-review",
      title: "Review deployment checklist before release",
      record: { state: { phase: "inbox" }, approval: { pending: true, approved_by: null } },
      created_at: 1000,
      updated_at: 1010,
    },
    {
      id: "t-2",
      slug: "build-fix",
      title: "Investigate flaky parser edge case",
      record: { state: { phase: "waiting_agent", target: "any" }, approval: { pending: false, approved_by: null } },
      created_at: 1001,
      updated_at: 1012,
    },
    {
      id: "t-3",
      slug: "active-work",
      title: "Implement connection reducer",
      record: { state: { phase: "working", owner: "agent-a", lease_until: 1500 }, approval: { pending: false, approved_by: null } },
      created_at: 1002,
      updated_at: 1015,
    },
    {
      id: "t-4",
      slug: "later-task",
      title: "Follow up on benchmark report",
      record: { state: { phase: "snoozed", wake_at: 5000 }, approval: { pending: false, approved_by: null } },
      created_at: 1003,
      updated_at: 1016,
    },
    {
      id: "t-5",
      slug: "done-task",
      title: "Ship phase 1 state machine",
      record: { state: { phase: "settled" }, approval: { pending: false, approved_by: "human" } },
      created_at: 1004,
      updated_at: 1018,
    },
  ];
}

test("bucket mapping groups phases into the four GTD buckets", () => {
  assert.deepEqual(BUCKETS, ["inbox", "working", "snoozed", "settled"]);
  assert.equal(bucketForPhase("inbox"), "inbox");
  assert.equal(bucketForPhase("waiting_agent"), "inbox");
  assert.equal(bucketForPhase("working"), "working");
  assert.equal(bucketForPhase("snoozed"), "snoozed");
  assert.equal(bucketForPhase("settled"), "settled");
});

test("empty inbox renders 0 to zero empty state", () => {
  const state = createInboxTuiState([]);
  const lines = renderInboxTui(state, 80, 12);
  const joined = lines.join("\n");
  assert.match(joined, /inbox \(0 to zero\)/i);
  assert.match(joined, /0 to zero/i);
  assert.match(joined, /done \(0\)/i);
  assert.match(joined, /e done/i);
  assert.equal(/\bsettle[d]?\b/i.test(joined), false, `unexpected settle wording in TUI: ${joined}`);
});

test("bucket switching with Tab and 1-4 and j/k movement", () => {
  let state = createInboxTuiState(sampleThreads());
  assert.equal(state.activeBucket, "inbox");
  assert.equal(state.selectedIndex, 0);
  assert.equal(state.viewState.view, "BucketList");

  // j moves down to second inbox item, j again clamps.
  state = reduceInboxTui(state, { type: "Key", key: "j" }).state;
  assert.equal(state.selectedIndex, 1);
  state = reduceInboxTui(state, { type: "Key", key: "j" }).state;
  assert.equal(state.selectedIndex, 1);

  // k moves back up to 0 and clamps.
  state = reduceInboxTui(state, { type: "Key", key: "k" }).state;
  assert.equal(state.selectedIndex, 0);
  state = reduceInboxTui(state, { type: "Key", key: "k" }).state;
  assert.equal(state.selectedIndex, 0);

  // Tab cycles inbox -> working -> snoozed -> settled -> inbox.
  state = reduceInboxTui(state, { type: "Key", key: "Tab" }).state;
  assert.equal(state.activeBucket, "working");
  state = reduceInboxTui(state, { type: "Key", key: "Tab" }).state;
  assert.equal(state.activeBucket, "snoozed");
  state = reduceInboxTui(state, { type: "Key", key: "Tab" }).state;
  assert.equal(state.activeBucket, "settled");
  state = reduceInboxTui(state, { type: "Key", key: "Tab" }).state;
  assert.equal(state.activeBucket, "inbox");

  // Number keys 1-4 switch directly.
  state = reduceInboxTui(state, { type: "Key", key: "3" }).state;
  assert.equal(state.activeBucket, "snoozed");
  state = reduceInboxTui(state, { type: "Key", key: "4" }).state;
  assert.equal(state.activeBucket, "settled");
  state = reduceInboxTui(state, { type: "Key", key: "2" }).state;
  assert.equal(state.activeBucket, "working");
  state = reduceInboxTui(state, { type: "Key", key: "1" }).state;
  assert.equal(state.activeBucket, "inbox");
});

test("Enter opens ThreadDetail and c/e/s/r trigger GTD actions and view transitions", () => {
  let state = createInboxTuiState(sampleThreads());

  // Enter opens detail view for first thread.
  let res = reduceInboxTui(state, { type: "Key", key: "Enter" });
  state = res.state;
  assert.deepEqual(state.viewState, { view: "ThreadDetail", threadId: "t-1", scrollOffset: 0 });
  const detailText = renderInboxTui(state, 80, 14).join("\n");
  assert.match(detailText, /deploy-review/);

  // Claim in detail view emits ClaimThread.
  res = reduceInboxTui(state, { type: "Key", key: "c" });
  assert.deepEqual(res.effects, [{ type: "ClaimThread", threadId: "t-1" }]);

  // Settle in detail view emits SettleThread.
  res = reduceInboxTui(state, { type: "Key", key: "e" });
  assert.deepEqual(res.effects, [{ type: "SettleThread", threadId: "t-1" }]);

  // Snooze opens SnoozePicker, j moves preset, Enter emits SnoozeThread.
  res = reduceInboxTui(state, { type: "Key", key: "s" });
  state = res.state;
  assert.deepEqual(state.viewState, { view: "SnoozePicker", threadId: "t-1", selectedPresetIndex: 0, returnTo: "ThreadDetail" });
  state = reduceInboxTui(state, { type: "Key", key: "j" }).state;
  assert.equal(state.viewState.selectedPresetIndex, 1);
  res = reduceInboxTui(state, { type: "Key", key: "Enter" });
  assert.deepEqual(res.effects, [
    { type: "SnoozeThread", threadId: "t-1", durationSeconds: SNOOZE_PRESETS[1].seconds },
  ]);
  assert.equal(res.state.viewState.view, "BucketList");

  // Reply opens ComposeReply, edits text, Backspace deletes, Enter submits.
  res = reduceInboxTui(res.state, { type: "Key", key: "r" });
  state = res.state;
  assert.deepEqual(state.viewState, { view: "ComposeReply", threadId: "t-1", draft: "", returnTo: "BucketList" });

  // Empty submit is rejected cleanly without emitting SubmitReply.
  res = reduceInboxTui(state, { type: "Key", key: "Enter" });
  assert.deepEqual(res.effects, []);
  assert.equal(res.state.viewState.view, "ComposeReply");

  for (const ch of ["O", "K", "!", "x"]) {
    state = reduceInboxTui(state, { type: "Key", key: ch }).state;
  }
  state = reduceInboxTui(state, { type: "Key", key: "Backspace" }).state;
  assert.equal(state.viewState.draft, "OK!");

  // A reply from the list opens the thread, so the reply shows when it lands.
  res = reduceInboxTui(state, { type: "Key", key: "Enter" });
  assert.deepEqual(res.effects[0], { type: "SubmitReply", threadId: "t-1", body: "OK!" });
  assert.deepEqual(res.effects.slice(1).map((e) => e.type), ["LoadThread"]);
  assert.equal(res.state.viewState.view, "ThreadDetail");

  // Escape from ThreadDetail returns to BucketList; q from BucketList emits Close.
  state = reduceInboxTui(res.state, { type: "Key", key: "Escape" }).state;
  assert.equal(state.viewState.view, "BucketList");
  const closeRes = reduceInboxTui(state, { type: "Key", key: "q" });
  assert.deepEqual(closeRes.effects, [{ type: "Close" }]);
});

test("narrow width clipping guarantees every line fits within width and height", () => {
  const states = [
    createInboxTuiState(sampleThreads()),
    reduceInboxTui(createInboxTuiState(sampleThreads()), { type: "Key", key: "Enter" }).state,
    reduceInboxTui(createInboxTuiState(sampleThreads()), { type: "Key", key: "r" }).state,
    reduceInboxTui(createInboxTuiState(sampleThreads()), { type: "Key", key: "s" }).state,
  ];

  for (const [width, height] of [
    [24, 10],
    [16, 6],
    [80, 14],
  ]) {
    for (const st of states) {
      const lines = renderInboxTui(st, width, height);
      assert.ok(lines.length <= height, `lines (${lines.length}) exceeded height (${height})`);
      for (const line of lines) {
        assert.ok(
          line.length <= width,
          `line length (${line.length}) exceeded width (${width}): ${JSON.stringify(line)}`,
        );
      }
    }
  }
});

test("normalizeTerminalKey maps escape sequences and openInboxOverlay bridges Pi ui.custom", async () => {
  assert.equal(normalizeTerminalKey("\r"), "Enter");
  assert.equal(normalizeTerminalKey("\t"), "Tab");
  assert.equal(normalizeTerminalKey("\x1b[Z"), "ShiftTab");
  assert.equal(normalizeTerminalKey("\x1b"), "Escape");
  assert.equal(normalizeTerminalKey("\x1b[A"), "ArrowUp");
  assert.equal(normalizeTerminalKey("\x1b[B"), "ArrowDown");
  assert.equal(normalizeTerminalKey("\x7f"), "Backspace");
  assert.equal(normalizeTerminalKey("j"), "j");

  const calls = [];
  const fakeClient = {
    async listThreads() {
      return sampleThreads();
    },
    async sendCommand(id, cmd) {
      calls.push(["cmd", id, cmd]);
      return {};
    },
    async postMessage(id, msg) {
      calls.push(["msg", id, msg]);
      return {};
    },
  };

  // Non-TUI fallback notifies with rendered inbox text.
  const notifications = [];
  await openInboxOverlay({ notify: (msg, level) => notifications.push({ msg, level }) }, fakeClient);
  assert.equal(notifications.length, 1);
  assert.match(notifications[0].msg, /inbox \(2 to zero\)/);

  // Interactive ui.custom overlay processes keystrokes and closes on q.
  let renders = 0;
  await openInboxOverlay(
    {
      custom(factory, opts) {
        assert.equal(opts.overlay, true);
        return new Promise((resolve) => {
          const tui = {
            terminal: { rows: 20 },
            requestRender() {
              renders += 1;
            },
          };
          const comp = factory(tui, {}, {}, () => resolve());
          const firstFrame = comp.render(70);
          assert.ok(firstFrame.length <= 20);
          comp.handleInput("c");
          comp.handleInput("r");
          comp.handleInput("h");
          comp.handleInput("i");
          comp.handleInput("\r");
          comp.handleInput("\x1b");
          comp.handleInput("s");
          comp.handleInput("1");
          comp.handleInput("e");
          comp.handleInput("q");
        });
      },
    },
    fakeClient,
  );

  // Wait deterministically for all async effects to settle.
  const end = Date.now() + 2_000;
  while (!calls.some((c) => c[0] === "cmd" && c[2].action === "settle") && Date.now() < end) {
    await new Promise((r) => setTimeout(r, 5));
  }
  assert.ok(renders > 0);
  assert.ok(calls.some((c) => c[0] === "cmd" && c[2].action === "claim"));
  assert.ok(calls.some((c) => c[0] === "msg" && c[2].body === "hi"));
  assert.ok(calls.some((c) => c[0] === "cmd" && c[2].action === "snooze"));
  assert.ok(calls.some((c) => c[0] === "cmd" && c[2].action === "settle"));
});

test("property check: random key sequences preserve closed viewState and bounds", () => {
  const validViews = new Set(["BucketList", "ThreadDetail", "ComposeReply", "SnoozePicker"]);
  const keys = ["j", "k", "Tab", "ShiftTab", "1", "2", "3", "4", "Enter", "c", "s", "e", "r", "a", "Backspace", "Escape", "q"];
  let state = createInboxTuiState(sampleThreads());
  let seed = 42;
  const nextInt = (max) => {
    seed = (seed * 1664525 + 1013904223) >>> 0;
    return seed % max;
  };

  for (let i = 0; i < 200; i += 1) {
    const key = keys[nextInt(keys.length)];
    state = reduceInboxTui(state, { type: "Key", key }).state;
    assert.ok(validViews.has(state.viewState.view));
    const lines = renderInboxTui(state, 32, 8);
    assert.ok(lines.length <= 8);
    for (const line of lines) {
      assert.ok(line.length <= 32);
    }
  }
});
