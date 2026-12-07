import test from "node:test";
import assert from "node:assert/strict";

import {
  computeLoopCopyCount,
  createCarouselState,
  filterActivityByAgent,
  filterAgentThreads,
  filterLivePeers,
  formatLastSeen,
  formatPeerLocation,
  groupPeerConversations,
  normalizeActivityPayload,
  transitionCarouselState,
} from "../src/agents-view.js";

test("normalizeActivityPayload pairs standalone ask and reply events with computed latency", () => {
  const raw = {
    peers: [{ handle: "release-bot", status: "online" }],
    events: [
      {
        id: "e1",
        type: "peer_ask",
        ask_id: "ask-1",
        at: 1000,
        from_handle: "release-bot",
        to_handle: "crucible-soak",
        body: "Is WAL patch green?",
      },
      {
        id: "e2",
        type: "ask_replied",
        ask_id: "ask-1",
        at: 1002,
        from_handle: "crucible-soak",
        to_handle: "release-bot",
        body: "Yes, 0 busy errors.",
      },
      {
        id: "e3",
        type: "peer_send",
        at: 1010,
        from_handle: "crucible-soak",
        to_handle: "postbox-ui",
        body: "Diff ready.",
      },
    ],
  };

  const { peers, items } = normalizeActivityPayload(raw);
  assert.equal(peers.length, 1);
  assert.equal(items.length, 2);
  assert.equal(items[0].kind, "ask");
  assert.equal(items[0].status, "replied");
  assert.equal(items[0].latency_ms, 2000);
  assert.equal(items[0].reply.body, "Yes, 0 busy errors.");
  assert.equal(items[1].kind, "send");
});

test("groupPeerConversations groups by sorted peer pair, tracks pending asks, and filters by agent", () => {
  const items = [
    {
      id: "1",
      kind: "ask",
      at: 100,
      from_handle: "release-bot",
      from_via: "agent",
      to_handle: "crucible-soak",
      to_via: "agent",
      body: "Check WAL?",
      status: "replied",
      reply: { id: "r1", at: 101, from_handle: "crucible-soak", from_via: "agent", body: "Green." },
    },
    {
      id: "2",
      kind: "send",
      at: 150,
      from_handle: "crucible-soak",
      from_via: "agent",
      to_handle: "release-bot",
      to_via: "agent",
      body: "Attached benchmark.",
    },
    {
      id: "3",
      kind: "ask",
      at: 200,
      from_handle: "release-bot",
      from_via: "agent",
      to_handle: "docs-sync",
      to_via: "agent",
      body: "Update docs?",
      status: "pending",
      reply: null,
    },
    {
      id: "4",
      kind: "form_answered",
      at: 220,
      from_handle: "release-bot",
      from_via: "agent",
      to_handle: "owner",
      to_via: "human",
      body: "Picked up human answer.",
    },
  ];

  const allConvos = groupPeerConversations(items);
  assert.equal(allConvos.length, 2);
  assert.equal(allConvos[0].key, "docs-sync::release-bot");
  assert.equal(allConvos[0].pendingAsks, 1);
  assert.equal(allConvos[1].key, "crucible-soak::release-bot");
  assert.equal(allConvos[1].items.length, 2);
  assert.equal(allConvos[1].lastSnippet, "Attached benchmark.");

  const wrenOnly = groupPeerConversations(items, "crucible-soak");
  assert.equal(wrenOnly.length, 1);
  assert.equal(wrenOnly[0].key, "crucible-soak::release-bot");

  const finchActivity = filterActivityByAgent(items, "release-bot");
  assert.equal(finchActivity.length, 4);
});

test("filterAgentThreads selects only active working/waiting_agent threads and filters by agent handle", () => {
  const threads = [
    { id: "t1", title: "Human inbox", record: { state: { phase: "inbox" } }, updated_at: 100 },
    {
      id: "t2",
      title: "Working thread",
      owner_handle: "release-bot",
      record: { state: { phase: "working", owner: "release-bot" } },
      updated_at: 200,
    },
    {
      id: "t3",
      title: "Waiting thread",
      record: { state: { phase: "waiting_agent", target: "crucible-soak" } },
      updated_at: 300,
    },
    {
      id: "t4",
      title: "Trashed working",
      trashed_at: 500,
      record: { state: { phase: "working", owner: "release-bot" } },
      updated_at: 400,
    },
  ];

  const allActive = filterAgentThreads(threads);
  assert.deepEqual(
    allActive.map((t) => t.id),
    ["t3", "t2"],
  );

  const finchActive = filterAgentThreads(threads, "release-bot");
  assert.deepEqual(
    finchActive.map((t) => t.id),
    ["t2"],
  );

  const wrenActive = filterAgentThreads(threads, "crucible-soak");
  assert.deepEqual(
    wrenActive.map((t) => t.id),
    ["t3"],
  );
});

test("normalizeActivityPayload pairs Rust correlation_id ask/reply, ask_failed, and human 'you' handle", () => {
  const raw = {
    peers: [],
    items: [
      {
        id: "1",
        kind: "ask",
        correlation_id: "ask-corr-1",
        from_handle: "postbox-ui",
        to_handle: "release-bot",
        body: "Ready for release?",
        status: "pending",
        created_at: 2000,
      },
      {
        id: "2",
        kind: "reply",
        correlation_id: "ask-corr-1",
        from_handle: "release-bot",
        to_handle: "postbox-ui",
        body: "All checks green.",
        status: "replied",
        latency_ms: 420,
        created_at: 2001,
      },
      {
        id: "3",
        kind: "ask",
        correlation_id: "ask-corr-2",
        from_handle: "postbox-ui",
        to_handle: "docs-sync",
        body: "Ping?",
        status: "pending",
        created_at: 2005,
      },
      {
        id: "4",
        kind: "ask_failed",
        correlation_id: "ask-corr-2",
        from_handle: "postbox-ui",
        to_handle: "docs-sync",
        body: "peer_offline",
        status: "failed",
        created_at: 2006,
      },
      {
        id: "5",
        kind: "form_answered",
        from_handle: "you",
        thread_id: "t-1",
        body: "Approved",
        created_at: 2010,
      },
    ],
  };

  const { items } = normalizeActivityPayload(raw);
  assert.equal(items.length, 3);
  assert.equal(items[0].kind, "ask");
  assert.equal(items[0].status, "replied");
  assert.equal(items[0].reply.body, "All checks green.");
  assert.equal(items[0].latency_ms, 420);

  assert.equal(items[1].kind, "ask");
  assert.equal(items[1].status, "failed");
  assert.equal(items[1].failure_reason, "peer_offline");

  assert.equal(items[2].kind, "form_answered");
  assert.equal(items[2].from_via, "human");
});

test("filterLivePeers keeps only online agents sorted by last_seen_at descending", () => {
  const peers = [
    { handle: "offline-bot", status: "offline", last_seen_at: 9999 },
    { handle: "stale-bot", status: "stale", last_seen_at: 9998 },
    { handle: "beta", status: "online", last_seen_at: 1010 },
    { handle: "alpha", status: "online", last_seen_at: 1020 },
    { handle: "aardvark", status: "online", last_seen_at: 1010 },
  ];
  const live = filterLivePeers(peers);
  assert.deepEqual(
    live.map((p) => p.handle),
    ["alpha", "aardvark", "beta"],
  );
});

test("formatLastSeen renders concise relative stats across all time ranges", () => {
  const now = 1_700_000_000;
  assert.equal(formatLastSeen(now - 2, now), "Last seen now");
  assert.equal(formatLastSeen(now + 10, now), "Last seen now");
  assert.equal(formatLastSeen(now - 14, now), "Last seen 14s");
  assert.equal(formatLastSeen(now - 125, now), "Last seen 2m");
  assert.equal(formatLastSeen(now - 7200, now), "Last seen 2h");
  assert.equal(formatLastSeen(now - 172_800, now), "Last seen 2d");
  assert.equal(formatLastSeen(0, now), "Last seen unknown");
  assert.equal(formatLastSeen(null, now), "Last seen unknown");
});

test("formatPeerLocation shortens home directories and hides internal plugin install paths", () => {
  assert.equal(
    formatPeerLocation({ machine: "agent-server", cwd: "/home/tester/dev/crucible" }),
    "agent-server · ~/dev/crucible",
  );
  assert.equal(
    formatPeerLocation({ machine: "workstation", cwd: "/Users/tester/dev/postbox" }),
    "workstation · ~/dev/postbox",
  );
  assert.equal(
    formatPeerLocation({ machine: "agent-server", cwd: "/home/tester/.gemini/config/plugins/postbox" }),
    "agent-server",
  );
  assert.equal(
    formatPeerLocation({ machine: "agent-server", cwd: "/home/tester/.claude/plugins/postbox" }),
    "agent-server",
  );
  assert.equal(formatPeerLocation({ address: "worker@host" }), "worker@host");
});

test("carousel state machine enforces closed transitions, multi-reason pauses, and terminal disposal", () => {
  let s = createCarouselState();
  assert.equal(s.phase, "Static");

  // Reduced motion or non-scrollable stays Static.
  s = transitionCarouselState(s, { type: "START", canScroll: true, reducedMotion: true });
  assert.equal(s.phase, "Static");
  s = transitionCarouselState(s, { type: "START", canScroll: false, reducedMotion: false });
  assert.equal(s.phase, "Static");

  // Start scrolling when eligible.
  s = transitionCarouselState(s, { type: "START", canScroll: true, reducedMotion: false });
  assert.equal(s.phase, "Scrolling");

  // Stacking hover + focus pauses requires both to resume before Scrolling returns.
  s = transitionCarouselState(s, { type: "PAUSE", reason: "hover" });
  assert.equal(s.phase, "Paused");
  s = transitionCarouselState(s, { type: "PAUSE", reason: "focus" });
  assert.deepEqual(s.reasons, ["hover", "focus"]);

  s = transitionCarouselState(s, { type: "RESUME", reason: "hover" });
  assert.equal(s.phase, "Paused");
  assert.deepEqual(s.reasons, ["focus"]);

  s = transitionCarouselState(s, { type: "RESUME", reason: "focus" });
  assert.equal(s.phase, "Scrolling");
  assert.deepEqual(s.reasons, []);

  // Disposed is terminal.
  s = transitionCarouselState(s, { type: "DISPOSE" });
  assert.equal(s.phase, "Disposed");
  assert.equal(
    transitionCarouselState(s, { type: "START", canScroll: true, reducedMotion: false }).phase,
    "Disposed",
  );

  // Copy count covers wide viewports plus wrap period cleanly and caps safely.
  assert.equal(computeLoopCopyCount(1200, 600), 4);
  assert.equal(computeLoopCopyCount(390, 800), 3);
  assert.equal(computeLoopCopyCount(50_000, 100), 12);
  assert.equal(computeLoopCopyCount(1200, 0), 1);
});
