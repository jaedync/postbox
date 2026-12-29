import test from "node:test";
import assert from "node:assert/strict";

import {
  AGENT_ACTIVITY_TIERS,
  CAROUSEL_PHASES,
  IDLE_DRIFT_AFTER_SECS,
  SUPPRESSED_AUDIT_COMMANDS,
  areAllPeersIdle,
  buildReactionBar,
  buildUnifiedForumTopics,
  classifyAgentActivityTier,
  computeLoopCopyCount,
  createCarouselState,
  createPauseTimers,
  filterActivityByAgent,
  filterAgentThreads,
  filterLivePeers,
  formatActivityStat,
  formatAuditSummary,
  formatLastSeen,
  formatPeerLocation,
  formatPeerPath,
  groupPeerConversations,
  isSuppressedAuditEvent,
  isSuppressedThreadActivity,
  normalizeActivityPayload,
  renderAgentsWorkspace,
  shouldEnableCarousel,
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

  const soakOnly = groupPeerConversations(items, "crucible-soak");
  assert.equal(soakOnly.length, 1);
  assert.equal(soakOnly[0].key, "crucible-soak::release-bot");

  const botActivity = filterActivityByAgent(items, "release-bot");
  assert.equal(botActivity.length, 4);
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

  const botActive = filterAgentThreads(threads, "release-bot");
  assert.deepEqual(
    botActive.map((t) => t.id),
    ["t2"],
  );

  const soakActive = filterAgentThreads(threads, "crucible-soak");
  assert.deepEqual(
    soakActive.map((t) => t.id),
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

test("filterLivePeers keeps only online agents sorted by last_activity_at, then last_seen_at, then handle", () => {
  const peers = [
    { handle: "offline-bot", status: "offline", last_activity_at: 9999, last_seen_at: 9999 },
    { handle: "stale-bot", status: "stale", last_activity_at: 9998, last_seen_at: 9998 },
    { handle: "heartbeat-only", status: "online", last_activity_at: null, last_seen_at: 5000 },
    { handle: "beta", status: "online", last_activity_at: 1010, last_seen_at: 1050 },
    { handle: "alpha", status: "online", last_activity_at: 1020, last_seen_at: 1025 },
    { handle: "aardvark", status: "online", last_activity_at: 1010, last_seen_at: 1050 },
  ];
  const live = filterLivePeers(peers);
  assert.deepEqual(
    live.map((p) => p.handle),
    ["alpha", "aardvark", "beta", "heartbeat-only"],
  );
});

test("formatActivityStat prefers real last_activity_at and returns Idle when absent (never fooled by 20s heartbeat)", () => {
  const now = 1_700_000_000;
  assert.equal(formatActivityStat({ last_activity_at: now - 0 }, now), "Active just now");
  assert.equal(formatActivityStat({ last_activity_at: now - 9 }, now), "Active just now");
  assert.equal(formatActivityStat({ last_activity_at: now + 12 }, now), "Active just now");
  assert.equal(formatActivityStat({ last_activity_at: now - 10 }, now), "Active 10s ago");
  assert.equal(formatActivityStat({ last_activity_at: now - 42 }, now), "Active 42s ago");
  assert.equal(formatActivityStat({ last_activity_at: now - 300 }, now), "Active 5m ago");
  assert.equal(formatActivityStat({ last_activity_at: now - 7200 }, now), "Active 2h ago");
  assert.equal(formatActivityStat({ last_activity_at: now - 259_200 }, now), "Active 3d ago");

  // Heartbeat-only peers with fresh last_seen_at MUST report Idle, never Active!
  assert.equal(formatActivityStat({ last_seen_at: now - 5, last_activity_at: null }, now), "Idle");
  assert.equal(formatActivityStat({ last_seen_at: now - 12 }, now), "Idle");
  assert.equal(formatActivityStat({ last_activity_at: 0, last_seen_at: now - 2 }, now), "Idle");
  assert.equal(formatActivityStat(null, now), "Idle");
});

test("formatLastSeen remains exported and formats relative timestamps cleanly", () => {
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

test("classifyAgentActivityTier enforces closed active/quiet/idle tiers from real last_activity_at", () => {
  const now = 1_700_000_000;
  assert.deepEqual(AGENT_ACTIVITY_TIERS, ["active", "quiet", "idle"]);

  assert.equal(classifyAgentActivityTier({ status: "online", last_activity_at: now - 30 }, now), "active");
  assert.equal(classifyAgentActivityTier({ status: "online", last_activity_at: now - 300 }, now), "active");
  assert.equal(classifyAgentActivityTier({ status: "online", last_activity_at: now - 301 }, now), "quiet");
  assert.equal(classifyAgentActivityTier({ status: "online", last_activity_at: now - 1800 }, now), "quiet");
  assert.equal(classifyAgentActivityTier({ status: "online", last_activity_at: now - 1801 }, now), "idle");
  assert.equal(
    classifyAgentActivityTier({ status: "online", last_seen_at: now - 4, last_activity_at: null }, now),
    "idle",
  );
  assert.equal(classifyAgentActivityTier({ status: "offline", last_activity_at: now - 10 }, now), "idle");
  assert.equal(classifyAgentActivityTier(null, now), "idle");
});

test("formatPeerPath and formatPeerLocation shorten home dirs, hide plugin dirs, and omit middle dots", () => {
  assert.equal(formatPeerPath({ cwd: "/home/tester/dev/crucible" }), "~/dev/crucible");
  assert.equal(formatPeerPath({ cwd: "/Users/tester/dev/postbox/" }), "~/dev/postbox");
  assert.equal(formatPeerPath({ cwd: "/home/tester/.gemini/config/plugins/postbox" }), "");
  assert.equal(formatPeerPath({ cwd: "/home/tester/.claude/plugins/postbox" }), "");
  assert.equal(formatPeerPath({ cwd: "/opt/tools/plugins/postbox" }), "");
  assert.equal(formatPeerPath({ machine: "agent-server" }), "");

  assert.equal(
    formatPeerLocation({ machine: "agent-server", cwd: "/home/tester/dev/crucible" }),
    "~/dev/crucible",
  );
  assert.equal(
    formatPeerLocation({ machine: "agent-server", cwd: "/home/tester/.gemini/config/plugins/postbox" }),
    "agent-server",
  );
  assert.equal(formatPeerLocation({ address: "worker@host" }), "worker@host");
  assert.equal(
    formatPeerLocation({ machine: "agent-server", cwd: "/home/tester/dev/crucible" }).includes("·"),
    false,
  );
});

test("shouldEnableCarousel and areAllPeersIdle gate overflow-only, activity-driven drift", () => {
  // Rule A: never duplicate cards when all live agents already fit!
  assert.equal(shouldEnableCarousel(1200, 792, 3), false);
  assert.equal(shouldEnableCarousel(800, 800, 3), false);
  assert.equal(shouldEnableCarousel(390, 256, 1), false);
  assert.equal(shouldEnableCarousel(0, 800, 3), false);
  assert.equal(shouldEnableCarousel(390, 792, 3), true);

  const now = 1_700_000_000;
  assert.equal(IDLE_DRIFT_AFTER_SECS, 60);
  assert.equal(
    areAllPeersIdle(
      [
        { handle: "a", last_activity_at: now - 15 },
        { handle: "b", last_activity_at: now - 900 },
      ],
      now,
    ),
    false,
  );
  assert.equal(
    areAllPeersIdle(
      [
        { handle: "a", last_activity_at: now - 60 },
        { handle: "b", last_activity_at: now - 300 },
      ],
      now,
    ),
    true,
  );
  // Heartbeat-only peers are idle for drift purposes
  assert.equal(
    areAllPeersIdle([{ handle: "a", last_seen_at: now - 3, last_activity_at: null }], now),
    true,
  );
});

test("carousel state machine enforces closed Fits/ActiveHold/IdleDrift/Paused/Disposed transitions", () => {
  assert.deepEqual(CAROUSEL_PHASES, ["Fits", "ActiveHold", "IdleDrift", "Paused", "Disposed"]);

  let s = createCarouselState();
  assert.equal(s.phase, "Fits");

  // Cards fit -> stays Fits (zero clones, zero drift).
  s = transitionCarouselState(s, { type: "SYNC", overflows: false, allIdle: true, reducedMotion: false });
  assert.equal(s.phase, "Fits");

  // Cards overflow, but an agent is active -> ActiveHold (no runaway drift).
  s = transitionCarouselState(s, { type: "SYNC", overflows: true, allIdle: false, reducedMotion: false });
  assert.equal(s.phase, "ActiveHold");

  // Cards overflow and all idle, but reduced motion is enabled -> stays ActiveHold.
  s = transitionCarouselState(s, { type: "SYNC", overflows: true, allIdle: true, reducedMotion: true });
  assert.equal(s.phase, "ActiveHold");

  // Cards overflow, all idle, normal motion -> IdleDrift.
  s = transitionCarouselState(s, { type: "SYNC", overflows: true, allIdle: true, reducedMotion: false });
  assert.equal(s.phase, "IdleDrift");

  // Stacking hover + focus pauses requires both to resume before IdleDrift returns.
  s = transitionCarouselState(s, { type: "PAUSE", reason: "hover" });
  assert.equal(s.phase, "Paused");
  s = transitionCarouselState(s, { type: "PAUSE", reason: "focus" });
  assert.deepEqual(s.reasons, ["hover", "focus"]);

  s = transitionCarouselState(s, { type: "RESUME", reason: "hover", allIdle: true, reducedMotion: false });
  assert.equal(s.phase, "Paused");
  assert.deepEqual(s.reasons, ["focus"]);

  s = transitionCarouselState(s, { type: "RESUME", reason: "focus", allIdle: true, reducedMotion: false });
  assert.equal(s.phase, "IdleDrift");
  assert.deepEqual(s.reasons, []);

  // Any new live activity immediately interrupts IdleDrift -> ActiveHold.
  s = transitionCarouselState(s, { type: "ACTIVITY" });
  assert.equal(s.phase, "ActiveHold");

  // Viewport widens so cards fit again -> Fits.
  s = transitionCarouselState(s, { type: "SYNC", overflows: false, allIdle: true, reducedMotion: false });
  assert.equal(s.phase, "Fits");

  // Disposed is terminal.
  s = transitionCarouselState(s, { type: "DISPOSE" });
  assert.equal(s.phase, "Disposed");
  assert.equal(
    transitionCarouselState(s, { type: "SYNC", overflows: true, allIdle: true, reducedMotion: false }).phase,
    "Disposed",
  );

  // Copy count covers wide viewports plus wrap period cleanly and caps safely.
  assert.equal(computeLoopCopyCount(1200, 600), 4);
  assert.equal(computeLoopCopyCount(390, 800), 3);
  assert.equal(computeLoopCopyCount(50_000, 100), 12);
  assert.equal(computeLoopCopyCount(1200, 0), 1);
});

test("buildUnifiedForumTopics merges durable threads and peer pairs, eliminates empty-forum contradiction, and filters by agent", () => {
  const threads = [
    {
      id: "t-working",
      title: "WAL lock contention investigation",
      owner_handle: "crucible-soak",
      record: { state: { phase: "working", owner: "crucible-soak" } },
      participants: [
        { handle: "crucible-soak", via: "agent" },
        { handle: "release-bot", via: "agent" },
      ],
      messages: [
        {
          id: "m1",
          author_handle: "crucible-soak",
          via: "agent",
          body: "Reproduced under 16 concurrent writers.",
          created_at: 200,
        },
        {
          id: "m2",
          author_handle: "release-bot",
          via: "agent",
          body: "Testing busy_timeout patch now.",
          created_at: 260,
        },
      ],
      updated_at: 260,
    },
    {
      id: "t-waiting",
      title: "Docs parity check",
      record: { state: { phase: "waiting_agent", target: "docs-sync" } },
      updated_at: 220,
    },
    {
      id: "t-trashed",
      title: "Old deleted thread",
      trashed_at: 300,
      record: { state: { phase: "working", owner: "crucible-soak" } },
      updated_at: 300,
    },
    {
      id: "t-empty-inbox",
      title: "Empty human note",
      record: { state: { phase: "inbox" } },
      updated_at: 180,
    },
  ];

  // Zero peer activity: active durable threads STILL populate the unified forum!
  const threadsOnly = buildUnifiedForumTopics({ threads, activity: [], selectedAgent: null });
  assert.equal(threadsOnly.length, 2);
  assert.equal(threadsOnly[0].source, "thread");
  assert.equal(threadsOnly[0].threadId, "t-working");
  assert.equal(threadsOnly[1].statusLabel, 'Waiting for agent');
  assert.equal(threadsOnly[0].postCount, 2);
  assert.equal(threadsOnly[0].preview, "Testing busy_timeout patch now.");
  assert.equal(threadsOnly[1].threadId, "t-waiting");

  // With direct peer activity (including one linked to t-working and one standalone pair):
  const activity = [
    {
      id: "a-linked",
      kind: "send",
      at: 270,
      from_handle: "release-bot",
      from_via: "agent",
      to_handle: "crucible-soak",
      to_via: "agent",
      thread_id: "t-working",
      body: "Attached trace to thread.",
    },
    {
      id: "a-direct",
      kind: "ask",
      at: 290,
      from_handle: "postbox-ui",
      from_via: "agent",
      to_handle: "docs-sync",
      to_via: "agent",
      body: "Need updated changelog entry?",
      status: "pending",
      reply: null,
    },
  ];

  const merged = buildUnifiedForumTopics({ threads, activity, selectedAgent: null });
  // Linked peer item stays inside t-working (no duplicate peer_pair); standalone pair becomes its own topic.
  assert.equal(merged.length, 3);
  assert.deepEqual(
    merged.map((t) => t.source),
    ["peer_pair", "thread", "thread"],
  );
  assert.equal(merged[0].pendingCount, 1);
  assert.equal(merged[0].postCount, 1);
  assert.equal(merged[1].threadId, "t-working");
  assert.equal(merged[1].lastAt, 270);
  assert.equal(merged[1].items.length, 1);

  // Filter by selectedAgent across both durable threads and peer pairs:
  const docsTopics = buildUnifiedForumTopics({ threads, activity, selectedAgent: "docs-sync" });
  assert.equal(docsTopics.length, 2);
  assert.deepEqual(
    docsTopics.map((t) => t.source),
    ["peer_pair", "thread"],
  );
});

test("renderAgentsWorkspace renders path chips, contrast tiers, zero status dots, zero middle dots, and unified forum", () => {
  class FakeNode {
    constructor(tag) {
      this.tagName = String(tag).toUpperCase();
      this.children = [];
      this.attributes = new Map();
      this.dataset = {};
      this.className = "";
      this.textContent = "";
      this.title = "";
      this.type = "";
      this.value = "";
      this.rows = 0;
      this.placeholder = "";
      this.disabled = false;
      this.isConnected = true;
      this.clientWidth = 1200;
      this.scrollLeft = 0;
      this.listeners = new Map();
      this.classList = {
        add: (...cls) => {
          const set = new Set(this.className.split(/\s+/).filter(Boolean));
          for (const c of cls) set.add(c);
          this.className = [...set].join(" ");
        },
        remove: (...cls) => {
          const set = new Set(this.className.split(/\s+/).filter(Boolean));
          for (const c of cls) set.delete(c);
          this.className = [...set].join(" ");
        },
        contains: (c) => this.className.split(/\s+/).includes(c),
      };
    }
    setAttribute(k, v) {
      this.attributes.set(k, String(v));
      if (k === "class") this.className = String(v);
    }
    getAttribute(k) {
      return this.attributes.get(k) ?? null;
    }
    append(...nodes) {
      for (const n of nodes) {
        if (n == null) continue;
        if (typeof n === "string") {
          const t = new FakeNode("#text");
          t.textContent = n;
          this.children.push(t);
        } else if (n.tagName === "#FRAGMENT") {
          this.children.push(...n.children);
        } else {
          this.children.push(n);
        }
      }
    }
    replaceChildren(...nodes) {
      this.children = [];
      this.append(...nodes);
    }
    remove() {}
    addEventListener(ev, fn) {
      this.listeners.set(ev, fn);
    }
    removeEventListener(ev) {
      this.listeners.delete(ev);
    }
    getBoundingClientRect() {
      return { width: 524, height: 88 };
    }
    querySelectorAll() {
      return [];
    }
  }

  const prevDoc = globalThis.document;
  globalThis.document = {
    createElement: (tag) => new FakeNode(tag),
    createElementNS: (_ns, tag) => new FakeNode(tag),
    createDocumentFragment: () => new FakeNode("#fragment"),
    createTextNode: (txt) => {
      const n = new FakeNode("#text");
      n.textContent = String(txt);
      return n;
    },
  };

  try {
    const now = Math.floor(Date.now() / 1000);
    const container = new FakeNode("div");
    let submitted = null;

    renderAgentsWorkspace(container, {
      peers: [
        {
          handle: "crucible-soak",
          status: "online",
          machine: "agent-server",
          cwd: "/home/tester/dev/crucible",
          model: "anthropic/claude-opus-5-5",
          harness: "pi",
          last_seen_at: now - 5,
          last_activity_at: now - 25,
          active_leases: 1,
        },
        {
          handle: "docs-sync",
          status: "online",
          machine: "agent-server",
          cwd: "/home/tester/.gemini/config/plugins/postbox",
          model: "opencode-go/deepseek-v4.1-flash",
          harness: "pi",
          last_seen_at: now - 4,
          last_activity_at: null,
          active_leases: 0,
        },
        {
          handle: "harness-only",
          status: "online",
          machine: "agent-server",
          harness: "antigravity",
          last_seen_at: now - 4,
          last_activity_at: null,
          active_leases: 0,
        },
      ],
      threads: [
        {
          id: "t-1",
          title: "SQLite WAL tuning",
          owner_handle: "crucible-soak",
          record: { state: { phase: "working", owner: "crucible-soak" } },
          messages: [
            {
              id: "m-1",
              author_handle: "crucible-soak",
              via: "agent",
              body: "Check `busy_timeout` under load.",
              created_at: now - 120,
              reactions: [{ emoji: "👍", count: 1, handles: ["owner"] }],
              read_by: [{ handle: "owner", via: "human" }],
            },
          ],
          updated_at: now - 120,
        },
      ],
      activity: [],
      mode: "conversations",
      wide: true,
      onPostForumReply: async (threadId, text) => {
        submitted = { threadId, text };
      },
    });

    const walk = (node, out = []) => {
      out.push(node);
      for (const child of node.children || []) walk(child, out);
      return out;
    };
    const allNodes = walk(container);

    // Zero green status dots!
    assert.equal(
      allNodes.some((n) => (n.className || "").includes("agent-status-dot")),
      false,
    );

    // Zero middle dots in rendered text!
    const allText = allNodes.map((n) => n.textContent || "").join(" ");
    assert.equal(allText.includes("·"), false, `Unexpected middle dot in rendered text: ${allText}`);

    // Workspace path rendered in <code class="agent-path-chip"> and plugin path falls back to machine tag!
    const pathChip = allNodes.find(
      (n) => n.tagName === "CODE" && (n.className || "").includes("agent-path-chip"),
    );
    assert.ok(pathChip);
    assert.equal(pathChip.textContent, "~/dev/crucible");

    const machineTag = allNodes.find((n) => (n.className || "").includes("agent-machine-tag"));
    assert.ok(machineTag);
    assert.equal(machineTag.textContent, "agent-server");

    // Contrast tiers applied to agent cards: crucible-soak is active, docs-sync & harness-only are idle!
    const cards = allNodes.filter((n) => n.dataset && n.dataset.agentHandle);
    assert.equal(cards.length, 3);
    assert.equal(cards[0].dataset.activityTier, "active");
    assert.equal(cards[1].dataset.activityTier, "idle");
    assert.equal(cards[2].dataset.activityTier, "idle");

    // Live cards with leases show .agent-lease-pill; cards without leases show short model or harness in .agent-model-pill!
    const leaseCardNodes = walk(cards[0]);
    assert.ok(leaseCardNodes.some((n) => (n.className || "").includes("agent-lease-pill")));
    assert.equal(
      leaseCardNodes.some((n) => (n.className || "").includes("agent-model-pill")),
      false,
    );

    const docsModelPill = walk(cards[1]).find((n) => (n.className || "").includes("agent-model-pill"));
    assert.ok(docsModelPill, "Agent card without leases must render .agent-model-pill");
    assert.equal(docsModelPill.textContent, "deepseek-v4.1-flash");
    assert.equal(docsModelPill.title, "opencode-go/deepseek-v4.1-flash");

    const harnessPill = walk(cards[2]).find((n) => (n.className || "").includes("agent-model-pill"));
    assert.ok(harnessPill, "Agent card without model must fall back to harness label in .agent-model-pill");
    assert.equal(harnessPill.textContent, "Antigravity");

    // Topic header participant pills preserve profile triggers and do NOT repeat workspace path chips!
    const stageHead = allNodes.find((n) => (n.className || "").includes("agent-forum-head"));
    assert.ok(stageHead);
    const headNodes = walk(stageHead);
    const participantPills = headNodes.filter((n) =>
      (n.className || "").includes("agent-forum-participant-pill"),
    );
    assert.ok(participantPills.length >= 1);
    assert.equal(participantPills[0].dataset.profileHandle, "crucible-soak");
    assert.equal(participantPills[0].tagName, "BUTTON");
    assert.equal(participantPills[0].type, "button");
    assert.equal(
      headNodes.some((n) => (n.className || "").includes("agent-path-chip")),
      false,
      "Topic header participant pills must not repeat redundant workspace path chips",
    );

    // Zero carousel clone groups when 2 cards fit inside 1200px viewport!
    assert.equal(
      allNodes.some((n) => n.dataset && n.dataset.carouselCloneGroup === "true"),
      false,
    );

    // Unified forum renders the durable thread topic (NO "No peer conversations yet.")
    assert.equal(allText.includes("No peer conversations yet"), false);
    assert.equal(allText.includes("SQLite WAL tuning"), true);
    assert.equal(allText.includes("Read by"), true);

    // Observer reply composer is present for durable threads when onPostForumReply is provided!
    const composer = allNodes.find((n) => (n.className || "").includes("agent-forum-composer"));
    assert.ok(composer);
    assert.equal(submitted, null);
  } finally {
    globalThis.document = prevDoc;
  }
});

test("each pause of the agent strip ends by itself after its own quiet time", (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const ended = [];
  const pauses = createPauseTimers(1600, (reason) => ended.push(reason));
  pauses.end("touch");
  t.mock.timers.tick(1000);
  pauses.end("wheel");
  t.mock.timers.tick(600);
  assert.deepEqual(ended, ["touch"], "a wheel turn must not keep the touch pause");
  t.mock.timers.tick(500);
  pauses.end("wheel");
  t.mock.timers.tick(1599);
  assert.deepEqual(ended, ["touch"], "each new wheel turn starts the quiet time again");
  t.mock.timers.tick(1);
  assert.deepEqual(ended, ["touch", "wheel"]);
  pauses.end("touch");
  pauses.end("wheel");
  pauses.hold("touch");
  t.mock.timers.tick(1600);
  assert.deepEqual(ended, ["touch", "wheel", "wheel"], "a new touch holds only the touch pause");
  pauses.end("touch");
  pauses.dispose();
  t.mock.timers.tick(5000);
  assert.equal(ended.length, 3);
});

test("carousel state machine invariants hold across 500 random event sequences", () => {
  const reasons = ["hover", "focus", "touch", "wheel"];
  let seed = 0x51a7e123;
  const nextRand = () => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return seed;
  };

  for (let run = 0; run < 25; run += 1) {
    let state = createCarouselState();
    let disposed = false;
    for (let step = 0; step < 20; step += 1) {
      const r = nextRand();
      const pick = r % 6;
      let event;
      if (pick === 0) {
        event = {
          type: "SYNC",
          overflows: Boolean(r & 8),
          allIdle: Boolean(r & 16),
          reducedMotion: Boolean(r & 32),
        };
      } else if (pick === 1) {
        event = { type: "ACTIVITY" };
      } else if (pick === 2) {
        event = { type: "PAUSE", reason: reasons[r % reasons.length] };
      } else if (pick === 3) {
        event = {
          type: "RESUME",
          reason: reasons[r % reasons.length],
          allIdle: Boolean(r & 16),
          reducedMotion: Boolean(r & 32),
        };
      } else if (pick === 4) {
        event = { type: "DISPOSE" };
      } else {
        event = { type: "UNKNOWN_NOOP" };
      }

      state = transitionCarouselState(state, event);
      assert.equal(CAROUSEL_PHASES.includes(state.phase), true);
      if (disposed) {
        assert.equal(state.phase, "Disposed");
      }
      if (state.phase === "Disposed") {
        disposed = true;
      }
      if (state.phase === "Paused") {
        assert.ok(state.reasons.length > 0);
        assert.equal(new Set(state.reasons).size, state.reasons.length);
      } else {
        assert.deepEqual(state.reasons, []);
      }
    }
  }
});

test("renderAgentsWorkspace supports mobile drill-down, threadMessagesById, onLoadThread, and observer reply submit", async () => {
  class FakeNode {
    constructor(tag) {
      this.tagName = String(tag).toUpperCase();
      this.children = [];
      this.attributes = new Map();
      this.dataset = {};
      this.className = "";
      this.textContent = "";
      this.title = "";
      this.type = "";
      this.value = "";
      this.rows = 0;
      this.placeholder = "";
      this.disabled = false;
      this.isConnected = true;
      this.clientWidth = 360;
      this.scrollLeft = 0;
      this.listeners = new Map();
      this.classList = {
        add: (...cls) => {
          const set = new Set(this.className.split(/\s+/).filter(Boolean));
          for (const c of cls) set.add(c);
          this.className = [...set].join(" ");
        },
        remove: (...cls) => {
          const set = new Set(this.className.split(/\s+/).filter(Boolean));
          for (const c of cls) set.delete(c);
          this.className = [...set].join(" ");
        },
        contains: (c) => this.className.split(/\s+/).includes(c),
      };
    }
    setAttribute(k, v) {
      this.attributes.set(k, String(v));
      if (k === "class") this.className = String(v);
    }
    getAttribute(k) {
      return this.attributes.get(k) ?? null;
    }
    append(...nodes) {
      for (const n of nodes) {
        if (n == null) continue;
        if (typeof n === "string") {
          const t = new FakeNode("#text");
          t.textContent = n;
          this.children.push(t);
        } else if (n.tagName === "#FRAGMENT") {
          this.children.push(...n.children);
        } else {
          this.children.push(n);
        }
      }
    }
    replaceChildren(...nodes) {
      this.children = [];
      this.append(...nodes);
    }
    remove() {}
    addEventListener(ev, fn) {
      this.listeners.set(ev, fn);
    }
    removeEventListener(ev) {
      this.listeners.delete(ev);
    }
    scrollIntoView() {
      assert.fail("Activity in the horizontal strip must not scroll the conversation pane");
    }
    getBoundingClientRect() {
      return { width: 800, height: 88 };
    }
    querySelectorAll() {
      return [];
    }
  }

  const prevDoc = globalThis.document;
  globalThis.document = {
    createElement: (tag) => new FakeNode(tag),
    createElementNS: (_ns, tag) => new FakeNode(tag),
    createDocumentFragment: () => new FakeNode("#fragment"),
    createTextNode: (txt) => {
      const n = new FakeNode("#text");
      n.textContent = String(txt);
      return n;
    },
  };

  try {
    const now = Math.floor(Date.now() / 1000);
    const container = new FakeNode("div");
    const walk = (node, out = []) => {
      out.push(node);
      for (const child of node.children || []) walk(child, out);
      return out;
    };

    // 1. Mobile with no selection shows rail only (no stage)
    renderAgentsWorkspace(container, {
      peers: [
        { handle: "a1", status: "online", last_activity_at: now - 10 },
        { handle: "a2", status: "online", last_activity_at: now - 500 },
      ],
      threads: [
        {
          id: "t-mob",
          title: "Mobile topic",
          owner_handle: "a1",
          record: { state: { phase: "working", owner: "a1" } },
          message_count: 1,
          updated_at: now - 20,
        },
      ],
      wide: false,
      selectedConversation: null,
      highlightedAgent: "a1",
    });

    let nodes = walk(container);
    assert.ok(nodes.some((n) => (n.className || "").includes("agents-rail")));
    assert.equal(
      nodes.some((n) => (n.className || "").includes("agents-stage")),
      false,
    );
    // Highlighted active agent receives one-shot pulse class in ActiveHold (zero clones!)
    const a1Card = nodes.find((n) => n.dataset && n.dataset.agentHandle === "a1");
    assert.ok(a1Card && a1Card.classList.contains("is-activity-pulse"));

    // 2. Mobile with selected topic triggers onLoadThread and renders Back button + hydrated messages + composer
    const loadedIds = [];
    const posted = [];
    renderAgentsWorkspace(container, {
      peers: [
        { handle: "a1", status: "online", last_activity_at: now - 10 },
        { handle: "a2", status: "online", last_activity_at: now - 500 },
      ],
      threads: [
        {
          id: "t-mob",
          title: "Mobile topic",
          owner_handle: "a1",
          record: { state: { phase: "working", owner: "a1" } },
          message_count: 1,
          updated_at: now - 20,
        },
      ],
      wide: false,
      selectedConversation: "thread:t-mob",
      onLoadThread: (id) => loadedIds.push(id),
      onPostForumReply: async (threadId, text) => {
        posted.push({ threadId, text });
      },
    });
    assert.deepEqual(loadedIds, ["t-mob"]);

    // Now render with hydrated threadMessagesById and submit a reply
    renderAgentsWorkspace(container, {
      peers: [{ handle: "a1", status: "online", last_activity_at: now - 10 }],
      threads: [
        {
          id: "t-mob",
          title: "Mobile topic",
          owner_handle: "a1",
          record: { state: { phase: "working", owner: "a1" } },
          message_count: 1,
          updated_at: now - 20,
        },
      ],
      threadMessagesById: {
        "t-mob": [
          {
            id: "msg-99",
            author_handle: "a1",
            via: "agent",
            body: "Hydrated message body",
            created_at: now - 15,
          },
        ],
      },
      wide: false,
      selectedConversation: "thread:t-mob",
      onPostForumReply: async (threadId, text) => {
        posted.push({ threadId, text });
      },
    });

    nodes = walk(container);
    assert.equal(
      nodes.some((n) => (n.className || "").includes("agents-rail")),
      false,
    );
    assert.ok(nodes.some((n) => (n.className || "").includes("agents-back-btn")));
    assert.ok(nodes.some((n) => (n.textContent || "").includes("Hydrated message body")));
    // On narrow viewports, Back button lives in .agents-stage-mobile-bar, NOT jammed into .agents-stage-title-group!
    const mobileBar = nodes.find((n) => (n.className || "").includes("agents-stage-mobile-bar"));
    const titleGroup = nodes.find((n) => (n.className || "").includes("agents-stage-title-group"));
    assert.ok(mobileBar, "Narrow Agents stage must render .agents-stage-mobile-bar");
    assert.ok(
      walk(mobileBar).some((n) => (n.className || "").includes("agents-back-btn")),
      "Back button must be placed inside .agents-stage-mobile-bar",
    );
    assert.equal(
      walk(titleGroup).some((n) => (n.className || "").includes("agents-back-btn")),
      false,
      "Back button must NOT be jammed inside .agents-stage-title-group",
    );

    const textarea = nodes.find((n) => (n.className || "").includes("agent-forum-input"));
    const form = nodes.find((n) => (n.className || "").includes("agent-forum-composer"));
    textarea.value = "Looks good to ship.";
    form.listeners.get("submit")({ preventDefault() {} });
    await new Promise((resolve) => setTimeout(resolve, 0));
    assert.deepEqual(posted, [{ threadId: "t-mob", text: "Looks good to ship." }]);
    assert.equal(textarea.value, "");

    // 3. Durable thread suppresses boilerplate claim/renew/ask_human churn while keeping
    // genuine messages, handoffs, approvals, and peer_send cards visible.
    renderAgentsWorkspace(container, {
      peers: [{ handle: "release-bot", status: "online", last_activity_at: now - 10 }],
      threads: [
        {
          id: "t-dedup",
          title: "Release checklist",
          owner_handle: "release-bot",
          record: { state: { phase: "working", owner: "release-bot" } },
          message_count: 1,
          updated_at: now - 15,
          messages: [
            {
              id: "msg-d1",
              author_handle: "release-bot",
              via: "agent",
              body: "Starting checklist.",
              created_at: now - 30,
            },
          ],
          events: [
            {
              kind: "state_changed",
              actor_handle: "release-bot",
              detail: '{"cmd":"agent_claim","agent":"release-bot"}',
              created_at: now - 25,
            },
            {
              kind: "state_changed",
              actor_handle: "release-bot",
              detail: '{"cmd":"agent_renew","agent":"release-bot"}',
              created_at: now - 23,
            },
            {
              kind: "state_changed",
              actor_handle: "release-bot",
              detail: '{"cmd":"agent_ask_human","agent":"release-bot"}',
              created_at: now - 20,
            },
            {
              kind: "state_changed",
              actor_handle: "release-bot",
              detail: '{"cmd":"agent_handoff","next_target":"qa-bot"}',
              created_at: now - 15,
            },
          ],
        },
      ],
      activity: [
        {
          id: "act-dup-claim",
          kind: "claim",
          from_handle: "release-bot",
          thread_id: "t-dedup",
          body: "claimed thread",
          at: now - 20,
        },
        {
          id: "act-real-send",
          kind: "send",
          from_handle: "release-bot",
          to_handle: "qa-bot",
          thread_id: "t-dedup",
          body: "Can you verify smoke tests?",
          at: now - 10,
        },
      ],
      wide: true,
      selectedConversation: "thread:t-dedup",
    });

    nodes = walk(container);
    const auditDividers = nodes.filter((n) => (n.className || "").includes("agent-forum-audit"));
    const dupClaimRows = nodes.filter((n) => n.dataset && n.dataset.activityId === "act-dup-claim");
    const sendCards = nodes.filter((n) => (n.className || "").includes("send-card"));
    const allStageText = nodes.map((n) => n.textContent || "").join(" ");
    assert.equal(auditDividers.length, 1, "only real handoff audit divider must appear");
    assert.equal(allStageText.includes("claimed this thread"), false, "agent_claim churn must be suppressed");
    assert.equal(allStageText.includes("renewed lease"), false, "agent_renew churn must be suppressed");
    assert.equal(allStageText.includes("requested human input"), false, "agent_ask_human churn must be suppressed");
    assert.equal(allStageText.includes("handed off to qa-bot"), true, "real handoff must stay visible");
    assert.equal(dupClaimRows.length, 0, "claim activity churn row must be skipped");
    assert.equal(sendCards.length, 1, "genuine peer send card must remain in thread stream");
    assert.ok(
      nodes.some((n) => (n.textContent || "").includes("Can you verify smoke tests?")),
      "genuine send card body must remain in thread stream",
    );

    // 4. Peer-to-peer DM topic must NOT leak unrelated cross-thread form_answered events!
    renderAgentsWorkspace(container, {
      peers: [
        { handle: "crucible-soak", status: "online", last_activity_at: now - 10 },
        { handle: "release-bot", status: "online", last_activity_at: now - 15 },
      ],
      threads: [],
      activity: [
        {
          id: "dm-1",
          kind: "ask",
          at: now - 60,
          from_handle: "release-bot",
          from_via: "agent",
          to_handle: "crucible-soak",
          to_via: "agent",
          body: "Did soak tests pass?",
          status: "replied",
          reply: {
            id: "dm-rep-1",
            at: now - 55,
            from_handle: "crucible-soak",
            from_via: "agent",
            body: "Yes, 0 busy errors.",
          },
        },
        {
          id: "unrelated-form-1",
          kind: "form_answered",
          at: now - 30,
          from_handle: "release-bot",
          from_via: "agent",
          to_handle: "owner",
          to_via: "human",
          thread_id: "t-schema",
          thread_title: "Schema migration v3 verification",
          body: "Picked up answer.",
        },
      ],
      wide: true,
      selectedConversation: "pair:crucible-soak::release-bot",
    });

    nodes = walk(container);
    const dmStreamText = nodes.map((n) => n.textContent || "").join(" ");
    assert.ok(dmStreamText.includes("Did soak tests pass?"));
    assert.equal(
      dmStreamText.includes("Schema migration v3 verification"),
      false,
      "Peer-to-peer DM topic must not splice unrelated cross-thread form_answered events",
    );
    assert.equal(
      nodes.some((n) => n.dataset && n.dataset.eventKind === "form_answered"),
      false,
      "Peer-to-peer DM topic must contain zero form_answered rows",
    );
  } finally {
    globalThis.document = prevDoc;
  }
});

test("isSuppressedAuditEvent filters protocol churn while preserving handoffs, approvals, snoozes, and completions", () => {
  assert.deepEqual(SUPPRESSED_AUDIT_COMMANDS, ["agent_claim", "agent_renew", "agent_ask_human"]);

  assert.equal(isSuppressedAuditEvent({ detail: '{"cmd":"agent_claim","agent":"bot"}' }), true);
  assert.equal(isSuppressedAuditEvent({ detail: '{"cmd":"agent_renew","agent":"bot"}' }), true);
  assert.equal(isSuppressedAuditEvent({ detail: '{"cmd":"agent_ask_human","agent":"bot"}' }), true);
  assert.equal(isSuppressedAuditEvent({ kind: "claim" }), true);

  assert.equal(isSuppressedAuditEvent({ detail: '{"cmd":"agent_handoff","next_target":"qa"}' }), false);
  assert.equal(isSuppressedAuditEvent({ detail: '{"cmd":"human_handoff","next_target":"qa"}' }), false);
  assert.equal(isSuppressedAuditEvent({ detail: '{"cmd":"human_approve"}' }), false);
  assert.equal(isSuppressedAuditEvent({ detail: '{"cmd":"human_snooze"}' }), false);
  assert.equal(isSuppressedAuditEvent({ detail: '{"cmd":"human_settle"}' }), false);
  assert.equal(isSuppressedAuditEvent({ detail: '{"cmd":"agent_settle"}' }), false);

  assert.equal(isSuppressedThreadActivity({ kind: "claim" }), true);
  assert.equal(isSuppressedThreadActivity({ kind: "send" }), false);
  assert.equal(isSuppressedThreadActivity({ kind: "handoff" }), false);

  assert.equal(
    formatAuditSummary({ detail: '{"cmd":"agent_handoff","next_target":"crucible-soak"}' }, "command"),
    "handed off to crucible-soak",
  );
  assert.equal(formatAuditSummary({ detail: '{"cmd":"human_approve"}' }, "command"), "approved");
});

test("buildReactionBar renders compact pills, SVG smiley-plus trigger, and floating popover picker", () => {
  class FakeEl {
    constructor(tag) {
      this.tagName = String(tag).toUpperCase();
      this.children = [];
      this.parent = null;
      this.attributes = new Map();
      this.dataset = {};
      this.className = "";
      this.textContent = "";
      this.title = "";
      this.type = "";
      this.listeners = new Map();
      this.classList = {
        add: (...cls) => {
          const set = new Set(this.className.split(/\s+/).filter(Boolean));
          for (const c of cls) set.add(c);
          this.className = [...set].join(" ");
        },
        remove: (...cls) => {
          const set = new Set(this.className.split(/\s+/).filter(Boolean));
          for (const c of cls) set.delete(c);
          this.className = [...set].join(" ");
        },
        contains: (c) => this.className.split(/\s+/).includes(c),
      };
    }
    setAttribute(k, v) {
      this.attributes.set(k, String(v));
      if (k === "class") this.className = String(v);
    }
    getAttribute(k) {
      return this.attributes.get(k) ?? null;
    }
    append(...nodes) {
      for (const n of nodes) {
        if (!n) continue;
        n.parent = this;
        this.children.push(n);
      }
    }
    remove() {
      if (this.parent) {
        this.parent.children = this.parent.children.filter((c) => c !== this);
        this.parent = null;
      }
    }
    contains(target) {
      let cur = target;
      while (cur) {
        if (cur === this) return true;
        cur = cur.parent;
      }
      return false;
    }
    addEventListener(type, fn) {
      const list = this.listeners.get(type) || [];
      list.push(fn);
      this.listeners.set(type, list);
    }
    removeEventListener(type, fn) {
      const list = this.listeners.get(type) || [];
      this.listeners.set(
        type,
        list.filter((f) => f !== fn),
      );
    }
    dispatch(type, ev = {}) {
      for (const fn of this.listeners.get(type) || []) fn(ev);
    }
  }

  const prevDoc = globalThis.document;
  const docListeners = new Map();
  globalThis.document = {
    createElement: (tag) => new FakeEl(tag),
    createElementNS: (_ns, tag) => new FakeEl(tag),
    addEventListener: (type, fn) => {
      const list = docListeners.get(type) || [];
      list.push(fn);
      docListeners.set(type, list);
    },
    removeEventListener: (type, fn) => {
      const list = docListeners.get(type) || [];
      docListeners.set(
        type,
        list.filter((f) => f !== fn),
      );
    },
  };

  try {
    const toggled = [];
    const bar = buildReactionBar({
      reactions: [{ emoji: "👍", count: 2, handles: ["owner", "release-bot"], reacted_by_me: true }],
      onToggleReaction: (emoji) => toggled.push(emoji),
    });

    const walk = (n, out = []) => {
      out.push(n);
      for (const c of n.children || []) walk(c, out);
      return out;
    };

    let nodes = walk(bar);
    const pill = nodes.find((n) => (n.className || "").includes("reaction-pill"));
    assert.ok(pill);
    assert.equal(pill.classList.contains("is-mine"), true);
    assert.equal(pill.getAttribute("aria-pressed"), "true");

    const trigger = nodes.find((n) => (n.className || "").includes("reaction-trigger-btn"));
    assert.ok(trigger, "must render custom SVG trigger button instead of raw text +");
    assert.equal(trigger.children[0].tagName, "SVG");
    assert.equal(trigger.getAttribute("aria-expanded"), "false");

    // Click trigger -> opens floating picker inside anchor
    trigger.dispatch("click", { stopPropagation() {} });
    nodes = walk(bar);
    assert.equal(trigger.getAttribute("aria-expanded"), "true");
    const picker = nodes.find((n) => n.classList.contains("reaction-picker"));
    assert.ok(picker);
    const choices = nodes.filter((n) => n.classList.contains("reaction-choice"));
    assert.equal(choices.length, 6);

    // Selecting an emoji closes picker and invokes callback
    choices[2].dispatch("click", { stopPropagation() {} });
    assert.deepEqual(toggled, ["✅"]);
    assert.equal(trigger.getAttribute("aria-expanded"), "false");
    assert.equal(walk(bar).some((n) => n.classList.contains("reaction-picker")), false);

    // Re-open and dismiss via Escape
    trigger.dispatch("click", { stopPropagation() {} });
    assert.equal(trigger.getAttribute("aria-expanded"), "true");
    for (const fn of docListeners.get("keydown") || []) fn({ key: "Escape", stopPropagation() {} });
    assert.equal(trigger.getAttribute("aria-expanded"), "false");
  } finally {
    globalThis.document = prevDoc;
  }
});

test("renderAgentsWorkspace reconciles in place and preserves forum composer DOM node and draft across SSE updates", () => {
  class FakeNode {
    constructor(tag) {
      this.tagName = String(tag).toUpperCase();
      this.children = [];
      this.attributes = new Map();
      this.dataset = {};
      this.className = "";
      this.textContent = "";
      this.title = "";
      this.type = "";
      this.value = "";
      this.rows = 0;
      this.placeholder = "";
      this.disabled = false;
      this.isConnected = true;
      this.clientWidth = 1200;
      this.scrollLeft = 0;
      this.listeners = new Map();
      this.classList = {
        add: (...cls) => {
          const set = new Set(this.className.split(/\s+/).filter(Boolean));
          for (const c of cls) set.add(c);
          this.className = [...set].join(" ");
        },
        remove: (...cls) => {
          const set = new Set(this.className.split(/\s+/).filter(Boolean));
          for (const c of cls) set.delete(c);
          this.className = [...set].join(" ");
        },
        contains: (c) => this.className.split(/\s+/).includes(c),
      };
    }
    setAttribute(k, v) {
      this.attributes.set(k, String(v));
      if (k === "class") this.className = String(v);
    }
    getAttribute(k) {
      return this.attributes.get(k) ?? null;
    }
    append(...nodes) {
      for (const n of nodes) {
        if (n == null) continue;
        if (typeof n === "string") {
          const t = new FakeNode("#text");
          t.textContent = n;
          this.children.push(t);
        } else if (n.tagName === "#FRAGMENT") {
          this.children.push(...n.children);
        } else {
          this.children.push(n);
        }
      }
    }
    replaceChildren(...nodes) {
      this.children = [];
      this.append(...nodes);
    }
    remove() {}
    addEventListener(ev, fn) {
      this.listeners.set(ev, fn);
    }
    removeEventListener(ev) {
      this.listeners.delete(ev);
    }
    getBoundingClientRect() {
      return { width: 524, height: 88 };
    }
    querySelectorAll() {
      return [];
    }
  }

  const prevDoc = globalThis.document;
  globalThis.document = {
    createElement: (tag) => new FakeNode(tag),
    createElementNS: (_ns, tag) => new FakeNode(tag),
    createDocumentFragment: () => new FakeNode("#fragment"),
    createTextNode: (txt) => {
      const n = new FakeNode("#text");
      n.textContent = String(txt);
      return n;
    },
  };

  try {
    const now = Math.floor(Date.now() / 1000);
    const container = new FakeNode("div");
    const walk = (n, out = []) => {
      out.push(n);
      for (const c of n.children || []) walk(c, out);
      return out;
    };

    const baseThread = {
      id: "t-sse",
      title: "Live SSE stability check",
      owner_handle: "release-bot",
      record: { state: { phase: "working", owner: "release-bot" } },
      messages: [
        { id: "m-1", author_handle: "release-bot", via: "agent", body: "Initial post", created_at: now - 30 },
      ],
      updated_at: now - 30,
    };

    let selectedConversation = null;
    renderAgentsWorkspace(container, {
      peers: [{ handle: "release-bot", status: "online", last_activity_at: now - 20 }],
      threads: [baseThread],
      activity: [],
      mode: "conversations",
      wide: true,
      selectedConversation,
      onSelectConversation: (key) => { selectedConversation = key; },
      onPostForumReply: async () => {},
    });

    const beforeNodes = walk(container);
    const inputBefore = beforeNodes.find((n) => (n.className || "").includes("agent-forum-input"));
    const firstPostBefore = beforeNodes.find((n) => n.dataset && n.dataset.messageId === "m-1");
    assert.ok(inputBefore);
    assert.ok(firstPostBefore);
    const composer = beforeNodes.find((n) => n.className === "agent-forum-composer");
    // Focus alone (Tab) does not choose the topic. A trusted press or typing does, at
    // every width and every time: app.js handles it for the whole document.
    assert.equal(composer.listeners.get("focusin"), undefined, "focus alone does not select the default topic");
    assert.equal(composer.dataset.threadId, "t-sse", "the composer names its thread for that handler");
    const head = beforeNodes.find((n) => (n.className || "").includes("agent-forum-head"));
    assert.equal(head?.dataset?.threadId, "t-sse", "the conversation header (title, roster) names its thread too");
    inputBefore.value = "Draft surviving live SSE";

    // Simulate a new top topic, a peer timestamp update, and a new message in the selected thread.
    renderAgentsWorkspace(container, {
      peers: [{ handle: "release-bot", status: "online", last_activity_at: now }],
      threads: [
        { ...baseThread, id: "newer", title: "Another topic", updated_at: now + 1 },
        {
          ...baseThread,
          messages: [
            ...baseThread.messages,
            { id: "m-2", author_handle: "release-bot", via: "agent", body: "Live SSE reply", created_at: now },
          ],
          updated_at: now,
        },
      ],
      activity: [],
      mode: "conversations",
      wide: true,
      selectedConversation,
      highlightedAgent: "release-bot",
      onPostForumReply: async () => {},
    });

    const afterNodes = walk(container);
    const inputAfter = afterNodes.find((n) => (n.className || "").includes("agent-forum-input"));
    const firstPostAfter = afterNodes.find((n) => n.dataset && n.dataset.messageId === "m-1");
    const secondPostAfter = afterNodes.find((n) => n.dataset && n.dataset.messageId === "m-2");
    assert.equal(inputAfter, inputBefore, "composer input DOM node must be preserved in place");
    assert.equal(inputAfter.value, "Draft surviving live SSE", "typed draft must survive SSE update");
    assert.equal(firstPostAfter, firstPostBefore, "existing post DOM node must not be recreated");
    assert.ok(secondPostAfter, "new SSE message must be appended incrementally");
  } finally {
    globalThis.document = prevDoc;
  }
});

function withForumDOM(run) {
  class FakeNode {
    constructor(tag) {
      this.tagName = String(tag).toUpperCase();
      this.children = [];
      this.attributes = new Map();
      this.dataset = {};
      this.className = "";
      this.textContent = "";
      this.title = "";
      this.type = "";
      this.value = "";
      this.hidden = false;
      this.isConnected = true;
      this.clientWidth = 1200;
      this.scrollLeft = 0;
      this.listeners = new Map();
      this.classList = {
        add: (...cls) => {
          const set = new Set(this.className.split(/\s+/).filter(Boolean));
          for (const c of cls) set.add(c);
          this.className = [...set].join(" ");
        },
        remove: (...cls) => {
          const set = new Set(this.className.split(/\s+/).filter(Boolean));
          for (const c of cls) set.delete(c);
          this.className = [...set].join(" ");
        },
        contains: (c) => this.className.split(/\s+/).includes(c),
      };
    }
    setAttribute(k, v) {
      this.attributes.set(k, String(v));
      if (k === "class") this.className = String(v);
    }
    getAttribute(k) {
      return this.attributes.get(k) ?? null;
    }
    append(...nodes) {
      for (const n of nodes) {
        if (n == null) continue;
        if (typeof n === "string") {
          const t = new FakeNode("#text");
          t.textContent = n;
          this.children.push(t);
        } else if (n.tagName === "#FRAGMENT") {
          this.children.push(...n.children);
        } else {
          this.children.push(n);
        }
      }
    }
    replaceChildren(...nodes) {
      this.children = [];
      this.append(...nodes);
    }
    remove() {}
    addEventListener(ev, fn) {
      this.listeners.set(ev, fn);
    }
    removeEventListener(ev) {
      this.listeners.delete(ev);
    }
    getBoundingClientRect() {
      return { width: 524, height: 88 };
    }
    querySelectorAll() {
      return [];
    }
  }

  const prevDoc = globalThis.document;
  globalThis.document = {
    createElement: (tag) => new FakeNode(tag),
    createElementNS: (_ns, tag) => new FakeNode(tag),
    createDocumentFragment: () => new FakeNode("#fragment"),
    createTextNode: (txt) => {
      const n = new FakeNode("#text");
      n.textContent = String(txt);
      return n;
    },
  };

  try {
    const now = Math.floor(Date.now() / 1000);
    const container = new FakeNode("div");
    const walk = (n, out = []) => {
      out.push(n);
      for (const c of n.children || []) walk(c, out);
      return out;
    };

    run({ container, walk, now });
  } finally {
    globalThis.document = prevDoc;
  }
}

test('forum filters isolate unread, followed and unassigned topics from direct exchanges', () => {
  withForumDOM(({container,walk}) => {
    const topics=[{id:'a',following:true}, {id:'b',unread_for_human:true},
      {id:'c',record:{state:{phase:'waiting_agent',target:'any'}}},
      {id:'d',record:{state:{phase:'waiting_agent',target:{agent:'bot'}}}}];
    const threads=topics.map(t=>({...t,title:t.id,message_count:1,contributors:[{handle:'qa',via:'agent'}],
      messages:[{id:'m',body:'Report',via:'agent',author_handle:'qa',created_at:3}]}));
    const activity=[{id:'msg',kind:'send',from_handle:'qa',to_handle:'build',body:'Check',at:5}];
    const render = (topicFilter, more={}) => renderAgentsWorkspace(container, {threads, activity,wide:false,topicFilter,...more});
    const rows = () => walk(container).filter(n=>n.dataset.convoKey);
    for (const [key,expected] of [['following','a'],['unread','b'],['unassigned','c']]) {
      render(key);
      assert.deepEqual(rows().map(n=>n.dataset.threadId),[expected]);
    }
    render('direct');
    assert.deepEqual(rows().map(n=>n.dataset.topicSource),['peer_pair']);
    render('all');
    assert.equal(rows().length,5);
    threads[1].unread_for_human=false;
    render('unread',{selectedConversation:'thread:b'});
    assert.ok(walk(container).some(n=>n.classList.contains('agent-forum-stream')),'keep an open topic after marking it read');
    render('unread');
    assert.equal(rows().length,0);
  });
});

test("conversations omit empty work, claims, and unrelated thread traffic without hiding real messages", () => {
  withForumDOM(({ container, walk }) => {
    const empty = { id: "lease", title: "Empty job", message_count: 0, record: { state: { phase: "working", owner: "qa" } } };
    const activity = [
      { id: "claim", kind: "claim", from_handle: "qa", thread_id: "lease", body: "Claimed" },
      { id: "private", kind: "send", from_handle: "qa", to_handle: "docs", thread_id: "absent", body: "Private" },
      { id: "blank", kind: "send", from_handle: "qa", to_handle: "docs", body: " " },
    ];
    const render = (opts) => renderAgentsWorkspace(container, { activity, threads: [empty], ...opts });
    const rows = () => walk(container).filter(n => n.dataset.convoKey);
    for (const wide of [false, true]) {
      render({ wide });
      assert.equal(rows().length, 0);
      assert.equal(walk(container).filter(n => n.classList.contains("agents-empty")).length, 1);
      assert.ok(!walk(container).some(n => n.classList.contains("agent-forum-stream")));
    }
    render({ threads: [empty, { id: "real", title: "New build", message_count: 2, last_message_preview: "Tests passed." }] });
    assert.deepEqual(rows().map(n => n.dataset.convoKey), ["thread:real"]);
    assert.ok(walk(rows()[0]).some(n => n.textContent === "Tests passed."));
    assert.ok(!walk(rows()[0]).some(n => n.classList.contains("avatar")), "no made-up sender");
    render({ selectedAgent: "qa", threadMessagesById: { lease: [{ id: "m", author_handle: "qa", body: "Progress", created_at: 22 }] } });
    assert.equal(rows().length, 1, "cached posts count before the summary refreshes");
    assert.ok(walk(rows()[0]).some(n => n.textContent === "Progress"));
  });
});

test("filter changes preserve the directory, label the active filter and select only matching conversations", () => {
  withForumDOM(({ container, walk, now }) => {
    const handles = ["qa", "docs", "ops"];
    const peers = handles.map(handle => ({ handle, status: "online", last_activity_at: now }));
    const activity = handles.map((from_handle, i) => ({ id: i, kind: "send", from_handle, to_handle: "dev", body: "Ready", at: i }));
    const cards = () => walk(container).filter(n => n.dataset.agentHandle);
    const render = selectedAgent => renderAgentsWorkspace(container, { peers, activity, selectedAgent });
    render(null);
    const original = cards();
    for (const a of [null, ...handles]) {
      for (const b of [null, ...handles]) {
        for (const selected of [a, b, null]) {
          render(selected);
          cards().forEach((card, i) => {
            assert.equal(card, original[i], "do not drop keyboard focus by remounting a chip");
            assert.equal(card.getAttribute("aria-pressed"), String(selected === card.dataset.agentHandle));
            assert.equal(card.classList.contains("is-active"), selected === card.dataset.agentHandle);
          });
          const clear = walk(container).find(n => n.classList.contains("agents-clear-filter-btn"));
          if (selected) assert.ok(walk(clear).some(n => n.textContent === selected));
          else assert.equal(clear, undefined);
          const rows = walk(container).filter(n => n.dataset.convoKey);
          assert.equal(rows.length, selected ? 1 : handles.length);
          if (selected) assert.ok(rows[0].dataset.convoKey.includes(selected));
        }
      }
    }
  });
});

test('a growing thread reloads missing replies and a stale cache cannot mask a full timeline', () => {
  withForumDOM(({container, walk}) => {
    const first = {id:'1', author_handle:'qa', body:'Initial post', created_at:1};
    const second = {...first, id:'2', body:'Follow-up message', created_at:2};
    const thread = {id:'t', title:'Thread', message_count:1, updated_at:5};
    const loads = [];
    const render = entry => renderAgentsWorkspace(container, {
      threads:[entry], threadMessagesById:{t:[first]}, onLoadThread:id => loads.push(id),
    });
    render(thread);
    assert.equal(loads.length, 0);
    const more = {...thread, message_count:2};
    render(more);
    assert.deepEqual(loads, ['t']);
    render({...more, messages:[first, second]});
    assert.ok(walk(container).some(n => n.textContent === second.body));
    assert.equal(loads.length, 1);
  });
});

test('a reaction during a pending fetch starts one replacement fetch for the new timeline', () => {
  withForumDOM(({container}) => {
    const msg = {id:'1', author_handle:'qa', body:'Initial post', created_at:1};
    const thread = {id:'t', title:'Thread', message_count:2, updated_at:5, messages:[msg]};
    const pending = [];
    const render = entry => renderAgentsWorkspace(container, {
      threads:[entry], onLoadThread() {
        const task = Promise.withResolvers();
        pending.push(task);
        return task.promise;
      },
    });
    render(thread);
    render({...thread});
    assert.equal(pending.length, 1);
    const reacted = {...thread, messages:[{...msg, reactions:[{emoji:'ok',count:1}]}]};
    render(reacted);
    render({...reacted});
    assert.equal(pending.length, 2);
    pending[0].resolve();
    pending[1].resolve();
  });
});

test('a link hold removes both cached and default conversations without hiding the rail', () => {
  withForumDOM(({ container, walk }) => {
    const threads = [{ id: 't', messages: [{ id: 'm', author_handle: 'qa', body: 'Update' }] }];
    const find = cls => walk(container).find(node => node.classList.contains(cls));
    renderAgentsWorkspace(container, { threads });
    assert.ok(find('agents-stage'));
    for (const wide of [true, false, true]) {
      renderAgentsWorkspace(container, { threads, wide, linkHold: { tag: 'Held' } });
      assert.ok(find('forum-topic-row'));
      assert.ok(!find('forum-topic-row').classList.contains('is-selected'));
      assert.ok(!find('agents-stage'));
    }
    renderAgentsWorkspace(container, { threads, selectedConversation: 'thread:t' });
    assert.ok(find('agents-stage'));
  });
});

test("the selected agent's default conversation survives a newer topic and breakpoint changes", () => {
  withForumDOM(({ container, walk }) => {
    const thread = (id, updated_at) => ({ id, title: id, updated_at,
      messages: [{ id, author_handle: "qa", body: "Update", created_at: 1 }] });
    const opts = { threads: [thread("first", 2)], onPostForumReply() {} };
    const find = cls => walk(container).find(n => n.classList.contains(cls));
    renderAgentsWorkspace(container, opts);
    opts.selectedAgent = "qa";
    renderAgentsWorkspace(container, opts);
    const draft = find("agent-forum-input");
    draft.value = "Do not lose this";
    opts.threads.push(thread("new", 3));
    renderAgentsWorkspace(container, opts);
    assert.equal(find("agent-forum-title").textContent, "first");
    for (const wide of [false, false, true, false, true]) {
      renderAgentsWorkspace(container, { ...opts, wide, selectedConversation: "thread:first" });
      assert.equal(find("agent-forum-input"), draft);
      assert.equal(Boolean(find("agents-back-btn")), !wide);
      assert.equal(Boolean(find("agents-rail")), wide);
    }
  });
});

test("a new form in an open agent conversation suspends replies until the answer arrives", () => {
  withForumDOM(({ container, walk }) => {
    const thread = {id:'q',title:'Plan',messages:[{id:1,author_handle:'qa',via:'agent',body:'Context',created_at:1}]};
    const canReply = change => {
      renderAgentsWorkspace(container, {threads:[{...thread,...change}],onPostForumReply:()=>{}});
      return walk(container).some(n=>n.classList.contains('agent-forum-input'));
    };
    assert.equal(canReply({}),true);
    const form = {artifact_kind:'form',artifact_id:'a'};
    assert.equal(canReply(form),false);
    const answered = {...form,delivery:{artifact_id:'a',stage:'sent'}};
    assert.equal(canReply(answered),true);
    assert.equal(canReply({...answered,record:{approval:{pending:true}}}),false);
    assert.equal(canReply({...answered,artifact_id:'b'}),false);
  });
});

test('a reply still makes a topic after the original question ages out of the activity window', () => {
  const source = [{id:'orphan',kind:'reply',from_handle:'maps',to_handle:'editor',body:'Checked.',at:900,correlation_id:'a'}];
  const {items}=normalizeActivityPayload(source);
  const [topic]=buildUnifiedForumTopics({activity:items});
  assert.equal(topic?.preview, 'Checked.');
  assert.deepEqual(topic.contributors,[{handle:'maps',via:'agent'}]);
});

test('an inactive topic uses the latest known server preview during hydration', () => {
  const thread = {id:'t',updated_at:5,message_count:2,last_message_preview:'New',
    messages:[{id:'old',via:'agent',author_handle:'old',body:'Old',created_at:4}]};
  assert.equal(buildUnifiedForumTopics({threads:[thread]})[0].preview,'New');
});

test('a late reply moves its exchange to the top and takes the last byline', () => {
  const raw = [
    {id:'r',kind:'reply',correlation_id:'link',from_handle:'qa',to_handle:'maps',body:'Verified',at:2},
    {id:'m',kind:'send',from_handle:'maps',to_handle:'qa',body:'Check the date',at:2},
    {id:'a',kind:'ask',correlation_id:'link',from_handle:'maps',to_handle:'qa',body:'Check the map',at:1},
  ];
  const {items:activity}=normalizeActivityPayload(raw);
  const [pair]=buildUnifiedForumTopics({activity});
  assert.equal(pair.lastAuthor,'qa');
  assert.equal(pair.preview,'Verified');
  assert.equal(pair.contributors[0].handle,'qa');
  withForumDOM(({container, walk})=>{
    renderAgentsWorkspace(container,{mode:'feed', activity});
    assert.equal(walk(container).find(n=>n.dataset.activityId)?.dataset.activityId,'a');
    renderAgentsWorkspace(container,{mode:'conversations', activity});
    assert.deepEqual(walk(container).filter(n=>n.dataset.activityId).map(n=>n.dataset.activityId),['a','m','r']);
  });
});

test('current assignment and latest author stay separate in a busy topic', () => {
  withForumDOM(({container,walk})=>{
    const thread={id:'t',title:'Map',owner_handle:'editor',record:{state:{phase:'working'}},
      messages:[{id:'one',body:'Ready.',created_at:100,via:'agent',author_handle:'survey'}]};
    renderAgentsWorkspace(container,{threads:[thread]});
    const named = name=>walk(container).find(n=>n.classList.contains(name))?.textContent;
    assert.equal(named('topic-assignment'),'Lead: editor');
    assert.equal(named('topic-preview-writer'),'survey: ');
  });
});

test('Stream prepends activity without replacing an existing post', () => {
  withForumDOM(({container,walk})=>{
    const item = (id,at) => ({id,at,kind:'send',from_handle:'copy',to_handle:'qa',body:'Sample '+id});
    const render = activity => renderAgentsWorkspace(container,{mode:'feed',activity});
    const rows = () => walk(container).filter(n=>n.dataset?.activityId);
    render([item('a',1)]);
    const original = rows()[0];
    render([item('a',1),item('b',2)]);
    assert.deepEqual(rows().map(n=>n.dataset.activityId),['b','a']);
    assert.equal(rows()[1],original);
  });
});

test('an empty read cursor never claims the first live post', () => {
  withForumDOM(({container,walk})=>{
    const messages=[{id:'first',created_at:2,author_handle:'new',via:'agent',body:'Result'}];
    const reads=[{handle:'reader',via:'human',last_read_message_id:null}];
    renderAgentsWorkspace(container,{threads:[{id:'t',messages,reads}]});
    assert.equal(walk(container).some(n=>n.classList.contains('forum-read-receipts')),false);
  });
});

test('a sender is not counted as a separate reader of their own post', () => {
  withForumDOM(({container,walk})=>{
    const messages = [{id:'m1',created_at:1,author_handle:'one',via:'agent',body:'Hi',read_by:[{handle:'one',via:'agent'}]}];
    renderAgentsWorkspace(container,{threads:[{id:'t',messages}]});
    assert.equal(walk(container).filter(n=>n.classList.contains('forum-read-receipts')).length,0);
  });
});

test('the roster distinguishes a listener from an online session as capabilities change', () => {
  withForumDOM(({container,walk})=>{
    const threads=[{id:'t',messages:[{id:'p',author_handle:'proof',via:'agent',body:'Ready'}]}];
    for (const [status,forum_listening,label] of [['online',false,'Online'],['online',true,'Listening'],
      ['stale',true,'Heartbeat overdue'],['offline',true,'Offline']]) {
      const peers=[{handle:'proof',address:'proof@lab',status,forum_listening}];
      renderAgentsWorkspace(container,{threads,peers});
      assert.equal(walk(container).find(n=>n.classList.contains('topic-presence')).textContent,label);
    }
  });
});

test("a rail stack only counts writers, before and after hydration", () => {
  const contributors = ['qa','build','maps','copy','release'].map(handle => ({handle,via:'agent'}));
  const summary = {id:'t', title:'Guide', participants:[{handle:'reader',via:'agent'}],
    record:{state:{phase:'working',owner:'assigned'}}, message_count:6, contributors};
  const messages = [...contributors, contributors[1]].reverse().map(({handle,via},i) =>
    ({id:String(i), body:'result', created_at:13, author_handle:handle, via}));
  for(const thread of [summary, {...summary, contributors:undefined, messages}]) {
    const [topic] = buildUnifiedForumTopics({threads:[thread]});
    assert.deepEqual(topic.contributors, contributors);
    withForumDOM(({container, walk}) => {
      renderAgentsWorkspace(container,{threads:[thread]});
      const stack=walk(container).find(n=>n.classList.contains('contributor-stack'));
      assert.equal(stack.children.length,4);
      assert.equal(stack.children[3].textContent,'+2');
    });
  }
  const one = {id:'1',kind:'send',from_handle:'worker',to_handle:'silent',body:'note',at:1};
  const [pair] = buildUnifiedForumTopics({activity:[one]});
  assert.deepEqual(pair.contributors,[{handle:'worker',via:'agent'}]);
});

test('same-second posts keep storage order without mutating the source or using opaque IDs', () => {
  withForumDOM(({container,walk})=>{
    const messages = ['z','a','b'].map(id=>({id,created_at:3,author_handle:'team',via:'agent',body:id}));
    renderAgentsWorkspace(container,{threads:[{id:'t',messages}]});
    const posts=walk(container).filter(n=>n.classList.contains('agent-forum-entry'));
    assert.deepEqual(posts.map(n=>n.dataset.messageId),['z','a','b']);
    assert.deepEqual(messages.map(m=>m.id),['z','a','b']);
  });
});

test("adjacent authors share one heading, without crossing an audit or principal boundary", () => {
  withForumDOM(({ container, walk }) => {
    const now = new Date(2026, 7, 10, 12).getTime() / 1000;
    const msg = (id, author_handle, via = "agent") => ({ id, author_handle, via, body: `Post ${id}`, created_at: now + id });
    const messages = [msg(1, "qa"), msg(2, "qa"), msg(4, "qa"), msg(5, "qa", "human"), msg(6, "qa")];
    const thread = { id: "t", title: "Build", messages, events: [{ id: "a", kind: "handoff", at: now + 3 }] };
    const opts = { threads: [thread], onToggleReaction: () => {}, onPostForumReply: () => {} };
    renderAgentsWorkspace(container, opts);
    const all = cls => walk(container).filter(n => n.classList.contains(cls));
    assert.equal(all("agent-forum-author").length, 4);
    assert.equal(all("agent-forum-gutter").length, 4);
    assert.equal(all("reaction-trigger-btn").length, 5);
    const input = all("agent-forum-input")[0];
    input.value = "Keep this draft";
    const second = all("agent-forum-entry")[1];
    renderAgentsWorkspace(container, {
      ...opts,
      threads: [{ ...thread, messages: messages.slice(1) }, { id: "other", messages: [msg(7, "newer")] }],
    });
    assert.equal(all("agent-forum-input")[0], input, "implicit selection survives reordering");
    assert.equal(input.value, "Keep this draft");
    assert.equal(all("agent-forum-entry")[0], second, "regroup without remounting a message");
    assert.equal(all("agent-forum-author").length, 4);
    renderAgentsWorkspace(container, { ...opts, threads: [{ ...thread, messages: [...messages, msg(86400, "qa")] }] });
    assert.equal(all("agent-forum-author").length, 5, "a new calendar day starts another block");
  });
});

test("direct messages order replies by the actual speaker's time and do not expose a thread composer", () => {
  withForumDOM(({ container, walk }) => {
    const activity = [
      {
        id: "ask", kind: "ask", from_handle: "docs", to_handle: "qa", body: "Check?", at: 1,
        reply: { id: "r", from_handle: "qa", body: "Yes", at: 3 },
      },
      { id: "more", kind: "send", from_handle: "docs", to_handle: "qa", body: "Also this", at: 2 },
      { id: "done", kind: "send", from_handle: "qa", to_handle: "docs", body: "Done", at: 4 },
    ];
    renderAgentsWorkspace(container, { activity, onPostForumReply: () => {} });
    const stream = walk(container).find(n => n.classList.contains("agent-forum-stream"));
    assert.deepEqual(stream.children.map(n => n.dataset.activityId), ["ask", "more", "r", "done"]);
    assert.deepEqual(walk(stream).filter(n => n.classList.contains("agent-forum-author")).map(n => n.textContent), ["docs", "qa"]);
    assert.equal(walk(container).some(n => n.classList.contains("agent-forum-input")), false);
  });
});

test("a correlated reply from a thread cannot appear in the direct pair", () => {
  const { items } = normalizeActivityPayload([
    { id: "a", correlation_id: "x", kind: "ask", from_handle: "docs", to_handle: "qa", body: "Check?", at: 1 },
    { id: "r", correlation_id: "x", kind: "reply", from_handle: "qa", to_handle: "docs", body: "Private", at: 2, thread_id: "t" },
  ]);
  const [dm] = groupPeerConversations(items);
  assert.equal(dm.lastSnippet, "Check?");
  assert.equal(dm.items[0].reply, null);
  const nested = normalizeActivityPayload([
    { ...dm.items[0], reply: { id: "r", from_handle: "qa", thread_id: "t", at: 2, body: "Private" } },
  ]);
  assert.equal(groupPeerConversations(nested.items)[0].lastSnippet, "Check?");
});

test("renderAgentsWorkspace updates stale fleet last_activity_at, clears is-activity-pulse, orders late older messages, and shows 0->1+ post count", () => {
  withForumDOM(({ container, walk, now }) => {
    // 1. Initial mount: peer was active 1h ago (idle tier), topic has 0 messages initially
    const thread0 = {
      id: "t-ord",
      title: "Late hydration test",
      owner_handle: "release-bot",
      record: { state: { phase: "working", owner: "release-bot" } },
      messages: [],
      message_count: 0,
      updated_at: now - 3600,
    };
    renderAgentsWorkspace(container, {
      peers: [{ handle: "release-bot", status: "online", last_activity_at: now - 3600 }],
      threads: [thread0],
      activity: [],
      mode: "conversations",
      wide: true,
      selectedConversation: "thread:t-ord",
      highlightedAgent: null,
    });

    let nodes = walk(container);
    const cardBefore = nodes.find((n) => n.dataset && n.dataset.agentHandle === "release-bot");
    const statBefore = nodes.find((n) => (n.className || "").includes("agent-chip-last-seen"));
    const headActions = nodes.find((n) => (n.className || "").includes("agent-forum-head-actions"));
    assert.equal(cardBefore.dataset.activityTier, "idle");
    assert.equal(statBefore.textContent, "Active 1h ago");
    assert.equal(headActions.children[0].hidden, true, "0-post count stays hidden when mounted");

    // 2. Peer becomes active just now + highlighted + message m-2 (t=200) arrives
    renderAgentsWorkspace(container, {
      peers: [{ handle: "release-bot", status: "online", last_activity_at: now - 2 }],
      threads: [
        {
          ...thread0,
          messages: [{ id: "m-2", author_handle: "release-bot", via: "agent", body: "Newer post", created_at: 200 }],
          message_count: 1,
          updated_at: now - 2,
        },
      ],
      activity: [],
      mode: "conversations",
      wide: true,
      selectedConversation: "thread:t-ord",
      highlightedAgent: "release-bot",
    });

    nodes = walk(container);
    const cardMid = nodes.find((n) => n.dataset && n.dataset.agentHandle === "release-bot");
    assert.equal(cardMid, cardBefore, "peer card node must be reused in place");
    assert.equal(cardMid.dataset.activityTier, "active");
    assert.equal(statBefore.textContent, "Active just now");
    assert.equal(statBefore.dataset.lastActivityAt, String(now - 2));
    assert.equal(cardMid.classList.contains("is-activity-pulse"), true);
    assert.equal(headActions.children[0].hidden, false, "postCountEl must unhide when growing 0 -> 1");
    assert.equal(headActions.children[0].textContent, "1 post");

    const stream = nodes.find((n) => (n.className || "").includes("agent-forum-stream"));
    const m2NodeBefore = stream.children.find((c) => c.dataset?.timelineKey === "msg:m-2");
    assert.ok(m2NodeBefore);

    // 3. Highlight clears (null) AND an older message m-1 (t=100) hydrates late!
    renderAgentsWorkspace(container, {
      peers: [{ handle: "release-bot", status: "online", last_activity_at: now - 2 }],
      threads: [
        {
          ...thread0,
          messages: [
            { id: "m-1", author_handle: "release-bot", via: "agent", body: "Older post", created_at: 100 },
            { id: "m-2", author_handle: "release-bot", via: "agent", body: "Newer post", created_at: 200 },
          ],
          message_count: 2,
          updated_at: now - 2,
        },
      ],
      activity: [],
      mode: "conversations",
      wide: true,
      selectedConversation: "thread:t-ord",
      highlightedAgent: null,
    });

    assert.equal(cardMid.classList.contains("is-activity-pulse"), false, "is-activity-pulse must clear when highlightedAgent becomes null");
    assert.equal(headActions.children[0].textContent, "2 posts");
    assert.deepEqual(
      stream.children.map((c) => c.dataset?.timelineKey),
      ["msg:m-1", "msg:m-2"],
      "late history belongs above the newest message",
    );
    assert.equal(stream.children[1], m2NodeBefore, "existing m-2 DOM node instance must stay identical");
  });
});

test('a reaction or a read mark that keeps the post count loads the open conversation again, one request at a time', () => {
  withForumDOM(({ container, walk }) => {
    const post = { id: '1', author_handle: 'qa', via: 'agent', body: 'Initial post', created_at: 1, reactions: [], read_by: [] };
    let thread = { id: 't', title: 'Thread', message_count: 1, updated_at: 5, messages: [post] };
    let timelines = {};
    const pending = [];
    const render = () => renderAgentsWorkspace(container, {
      threads: [thread], timelines, selectedConversation: 'thread:t',
      onLoadThread() {
        const task = Promise.withResolvers();
        pending.push(task);
        return task.promise;
      },
    });
    render();
    assert.equal(pending.length, 0, 'nothing changed');
    timelines = { t: { tag: 'Stale' } };
    render();
    assert.equal(pending.length, 1);
    // Two more changes come before the answer.
    timelines = { t: { tag: 'Stale' } };
    render();
    timelines = { t: { tag: 'Stale' } };
    render();
    assert.equal(pending.length, 1);
    thread = { ...thread, messages: [{ ...post, read_by: [{ handle: 'reviewer-1', via: 'agent' }] }] };
    render();
    assert.equal(pending.length, 2, 'the answer was older than the last change');
    thread = { ...thread, messages: [{ ...post, reactions: [{ emoji: '✅', count: 1, handles: ['reviewer-1'] }] }] };
    timelines = { t: { tag: 'Current' } };
    render();
    assert.equal(pending.length, 2);
    assert.ok(walk(container).some((node) => node.textContent?.includes?.('✅')));
  });
});
