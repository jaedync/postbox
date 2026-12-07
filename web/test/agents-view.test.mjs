import test from "node:test";
import assert from "node:assert/strict";

import {
  filterActivityByAgent,
  filterAgentThreads,
  groupPeerConversations,
  normalizeActivityPayload,
} from "../src/agents-view.js";

test("normalizeActivityPayload pairs standalone ask and reply events with computed latency", () => {
  const raw = {
    peers: [{ handle: "cedar-finch", status: "online" }],
    events: [
      {
        id: "e1",
        type: "peer_ask",
        ask_id: "ask-1",
        at: 1000,
        from_handle: "cedar-finch",
        to_handle: "cobalt-wren",
        body: "Is WAL patch green?",
      },
      {
        id: "e2",
        type: "ask_replied",
        ask_id: "ask-1",
        at: 1002,
        from_handle: "cobalt-wren",
        to_handle: "cedar-finch",
        body: "Yes, 0 busy errors.",
      },
      {
        id: "e3",
        type: "peer_send",
        at: 1010,
        from_handle: "cobalt-wren",
        to_handle: "amber-lark",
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
      from_handle: "cedar-finch",
      from_via: "agent",
      to_handle: "cobalt-wren",
      to_via: "agent",
      body: "Check WAL?",
      status: "replied",
      reply: { id: "r1", at: 101, from_handle: "cobalt-wren", from_via: "agent", body: "Green." },
    },
    {
      id: "2",
      kind: "send",
      at: 150,
      from_handle: "cobalt-wren",
      from_via: "agent",
      to_handle: "cedar-finch",
      to_via: "agent",
      body: "Attached benchmark.",
    },
    {
      id: "3",
      kind: "ask",
      at: 200,
      from_handle: "cedar-finch",
      from_via: "agent",
      to_handle: "moss-kestrel",
      to_via: "agent",
      body: "Update docs?",
      status: "pending",
      reply: null,
    },
    {
      id: "4",
      kind: "form_answered",
      at: 220,
      from_handle: "cedar-finch",
      from_via: "agent",
      to_handle: "owner",
      to_via: "human",
      body: "Picked up human answer.",
    },
  ];

  const allConvos = groupPeerConversations(items);
  assert.equal(allConvos.length, 2);
  assert.equal(allConvos[0].key, "cedar-finch::moss-kestrel");
  assert.equal(allConvos[0].pendingAsks, 1);
  assert.equal(allConvos[1].key, "cedar-finch::cobalt-wren");
  assert.equal(allConvos[1].items.length, 2);
  assert.equal(allConvos[1].lastSnippet, "Attached benchmark.");

  const wrenOnly = groupPeerConversations(items, "cobalt-wren");
  assert.equal(wrenOnly.length, 1);
  assert.equal(wrenOnly[0].key, "cedar-finch::cobalt-wren");

  const finchActivity = filterActivityByAgent(items, "cedar-finch");
  assert.equal(finchActivity.length, 4);
});

test("filterAgentThreads selects only active working/waiting_agent threads and filters by agent handle", () => {
  const threads = [
    { id: "t1", title: "Human inbox", record: { state: { phase: "inbox" } }, updated_at: 100 },
    {
      id: "t2",
      title: "Working thread",
      owner_handle: "cedar-finch",
      record: { state: { phase: "working", owner: "cedar-finch" } },
      updated_at: 200,
    },
    {
      id: "t3",
      title: "Waiting thread",
      record: { state: { phase: "waiting_agent", target: "cobalt-wren" } },
      updated_at: 300,
    },
    {
      id: "t4",
      title: "Trashed working",
      trashed_at: 500,
      record: { state: { phase: "working", owner: "cedar-finch" } },
      updated_at: 400,
    },
  ];

  const allActive = filterAgentThreads(threads);
  assert.deepEqual(
    allActive.map((t) => t.id),
    ["t3", "t2"],
  );

  const finchActive = filterAgentThreads(threads, "cedar-finch");
  assert.deepEqual(
    finchActive.map((t) => t.id),
    ["t2"],
  );

  const wrenActive = filterAgentThreads(threads, "cobalt-wren");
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
        from_handle: "amber-lark",
        to_handle: "cedar-finch",
        body: "Ready for release?",
        status: "pending",
        created_at: 2000,
      },
      {
        id: "2",
        kind: "reply",
        correlation_id: "ask-corr-1",
        from_handle: "cedar-finch",
        to_handle: "amber-lark",
        body: "All checks green.",
        status: "replied",
        latency_ms: 420,
        created_at: 2001,
      },
      {
        id: "3",
        kind: "ask",
        correlation_id: "ask-corr-2",
        from_handle: "amber-lark",
        to_handle: "moss-kestrel",
        body: "Ping?",
        status: "pending",
        created_at: 2005,
      },
      {
        id: "4",
        kind: "ask_failed",
        correlation_id: "ask-corr-2",
        from_handle: "amber-lark",
        to_handle: "moss-kestrel",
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
