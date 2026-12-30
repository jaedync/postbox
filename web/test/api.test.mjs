import test from "node:test";
import assert from "node:assert/strict";

import {
  createApiClient,
  normalizeArtifact,
  normalizeGalleryAction,
  normalizeHunkAction,
  normalizePasswordStatus,
} from "../src/api.js";

function makeJsonResponse(status, body) {
  return {
    ok: status >= 200 && status < 300,
    status,
    statusText: String(status),
    async json() {
      return body;
    },
    async text() {
      return typeof body === "string" ? body : JSON.stringify(body);
    },
  };
}

test("activity and artifact list requests carry the next offset and filters", async () => {
  const paths = [];
  const api = createApiClient({ demoMode: false, getToken: () => "test", fetchImpl: async path => {
    paths.push(path);
    return makeJsonResponse(200, { items: [], hits: [], has_more: false, next_offset: null });
  } });
  await api.getActivity({ offset: 100, limit: 40 });
  await api.listArtifacts({ q: "two words", limit: 10, offset: 20 });
  await api.listArtifacts({ thread_id: "thread", offset: 200 });
  assert.deepEqual(paths, ["/api/activity?limit=40&offset=100", "/api/artifacts?q=two+words&limit=10&offset=20",
    "/api/artifacts?thread_id=thread&offset=200"]);
});

test("the library follows artifact offsets on a hub without the grid API and accepts legacy lists", async () => {
  const paths = [];
  const row = id => ({ id, updated_at: 10, title: id, kind: 'markdown' });
  const api = createApiClient({ demoMode: false, getToken: () => "test", fetchImpl: async path => {
    paths.push(path);
    if (path.startsWith('/api/library')) return makeJsonResponse(404, {});
    return makeJsonResponse(200, path.includes('offset=2') ? [row('a')]
      : { artifacts: [row('c'), row('b')], has_more: true, next_offset: 2 });
  } });
  const page = await api.listLibrary({});
  assert.deepEqual(page.items.map(item => item.id), ['c', 'b']);
  const tail = await api.listLibrary({ before: page.next });
  assert.deepEqual(tail.items.map(item => item.id), ['a']);
  assert.equal(tail.next, null);
  assert.equal(tail.counts.document, 3);
  assert.equal(paths.length, 3);
});

test("activity pages deduplicate overlaps and keep older items through head refreshes", async () => {
  const { mergeActivityPage } = await import('../src/api.js');
  const row = id => ({ id, kind: 'send', body: 'note' });
  const main = { items: [row(4), row(3)], has_more: true, next_offset: 2 };
  const first = mergeActivityPage(null, main);
  const more = mergeActivityPage(first, { items: [row(3), row(2)], next_offset: 4, has_more: true }, 2);
  assert.deepEqual(more.items.map(item => item.id), [4, 3, 2]);
  const refreshed = mergeActivityPage(more, { ...main, items: [row(5), row(4)] });
  assert.deepEqual(refreshed.items.map(item => item.id), [5, 4, 3, 2]);
  assert.equal(refreshed.next, 4);
  assert.deepEqual(mergeActivityPage(first, [row(6)]), { items: [row(6)], next: null });
  assert.throws(() => mergeActivityPage(first, { ...main, next_offset: 2 }, 2), /offset/i);
  assert.throws(() => mergeActivityPage(first, { items: [], has_more: true, next_offset: 3 }, 2), /offset/i);
});

test("a published attachment on a thread opens its own revision, not the latest attachment of that thread", async () => {
  const api = createApiClient({ demoMode: false, getToken: () => "test", fetchImpl: async path =>
    path.startsWith("/api/library") ? makeJsonResponse(405, {}) : makeJsonResponse(200, {
      artifacts: [{ id: 'earlier', thread_id: 'thread', kind: 'markdown', title: 'Draft', updated_at: 10 }],
    }) });
  const { itemHref } = await import('../src/library.js');
  const page = await api.listLibrary();
  assert.equal(itemHref(page.items[0]), '#/artifact/earlier');
});

test("live api client calls reviewHunk, decideGalleryItem, addArtifactComment, and listArtifacts with bearer auth", async () => {
  const requests = [];
  const fetchImpl = async (url, opts = {}) => {
    requests.push({
      url,
      method: opts.method || "GET",
      headers: opts.headers || {},
      body: opts.body ? JSON.parse(opts.body) : null,
    });
    if (url.includes("/hunks/")) {
      return makeJsonResponse(200, { artifact_id: "art-diff", hunk_id: "f0-h0", state: "accepted", via: "human" });
    }
    if (url.includes("/gallery/")) {
      return makeJsonResponse(200, { artifact_id: "art-gal", item_id: "img-1", decision: "picked", via: "human" });
    }
    if (url.includes("/comments")) {
      return makeJsonResponse(201, {
        id: "c-1",
        artifact_id: "art-md",
        anchor_kind: "selection",
        anchor_target: "blk-2",
        body: "Looks good",
        author: "owner",
        via: "human",
      });
    }
    if (url.startsWith("/api/artifacts?")) {
      return makeJsonResponse(200, { artifacts: [{ id: "art-md", kind: "markdown" }] });
    }
    return makeJsonResponse(404, { error: "not found" });
  };

  const api = createApiClient({
    demoMode: false,
    getToken: () => "tok-human-test",
    fetchImpl,
  });

  const hunkRes = await api.reviewHunk("art-diff", "f0-h0", "accepted", 3);
  assert.equal(hunkRes.state, "accepted");
  assert.equal(requests[0].url, "/api/artifacts/art-diff/hunks/f0-h0/review");
  assert.equal(requests[0].method, "POST");
  assert.equal(requests[0].headers.Authorization, "Bearer tok-human-test");
  assert.deepEqual(requests[0].body, { action: "accept", artifact_rev: 3 });

  const galRes = await api.decideGalleryItem("art-gal", "img-1", "pick", 2);
  assert.equal(galRes.decision, "picked");
  assert.equal(requests[1].url, "/api/artifacts/art-gal/gallery/img-1/decide");
  assert.equal(requests[1].method, "POST");
  assert.deepEqual(requests[1].body, { action: "pick", artifact_rev: 2 });

  const commentRes = await api.addArtifactComment("art-md", "selection", "blk-2", "Looks good");
  assert.equal(commentRes.anchor_target, "blk-2");
  assert.equal(requests[2].url, "/api/artifacts/art-md/comments");
  assert.equal(requests[2].method, "POST");
  assert.deepEqual(requests[2].body, {
    anchor_kind: "selection",
    anchor_target: "blk-2",
    body: "Looks good",
  });

  const listed = await api.listArtifacts({ kind: "markdown", limit: 10 });
  assert.equal(listed.artifacts.length, 1);
  assert.equal(requests[3].url, "/api/artifacts?kind=markdown&limit=10");
  assert.equal(requests[3].method, "GET");
});

test('session history uses authenticated exact lookups and never fetches in demo', async () => {
  const paths = [];
  const options = {getToken: () => 'synthetic', fetchImpl: async (path, init) => {
    paths.push(path);
    assert.equal(init.credentials, 'same-origin');
    assert.equal(init.headers.Authorization, 'Bearer synthetic');
    assert.equal(init.cache, 'no-store');
    return makeJsonResponse(200, null);
  }};
  const live = createApiClient(options);
  await live.getSessionHistory({peer:'worker@one', handle:'worker'});
  await live.getSessionHistory({handle:'worker'});
  await createApiClient({...options, demoMode:true}).getSessionHistory({handle:'worker'});
  assert.deepEqual(paths, ['/api/peers/history?peer=worker%40one','/api/peers/history?handle=worker']);
});

test("live api client surfaces 403 and 409 rejections instead of dropping or faking success", async () => {
  const fetchImpl = async (url) => {
    if (url.includes("/hunks/")) {
      return makeJsonResponse(403, { error: "human authority required", code: "human_authority_required" });
    }
    return makeJsonResponse(409, { error: "stale artifact_rev", code: "rev_conflict" });
  };

  const api = createApiClient({
    demoMode: false,
    getToken: () => "tok-agent",
    fetchImpl,
  });

  await assert.rejects(
    () => api.reviewHunk("art-diff", "f0-h0", "accept", 1),
    (err) => err.status === 403 && /human authority required/i.test(err.message),
  );

  await assert.rejects(
    () => api.decideGalleryItem("art-gal", "img-1", "remove", 1),
    (err) => err.status === 409 && /stale artifact_rev/i.test(err.message),
  );
});

test("submitArtifactAnswers sends expected_rev and artifact_rev, handles 409 current_rev, and never fakes approved_by", async () => {
  const sent = [];
  let mode = "ok";
  const fetchImpl = async (url, opts) => {
    sent.push({ url, body: JSON.parse(opts.body) });
    if (mode === "conflict") {
      return makeJsonResponse(409, { error: "stale rev", current_rev: 5 });
    }
    return makeJsonResponse(200, {
      id: 9,
      artifact_id: "art-form-1",
      artifact_rev: 2,
      server_rev: 4,
      via: "human",
      principal_id: "owner",
      answers: { env: "prod" },
      created_at: 1700000000,
    });
  };

  const api = createApiClient({
    demoMode: false,
    getToken: () => "tok-human",
    fetchImpl,
  });

  const ok = await api.submitArtifactAnswers("art-form-1", {
    server_rev: 3,
    artifact_rev: 2,
    answers: { env: "prod" },
  });
  assert.equal(sent[0].url, "/api/artifacts/art-form-1/answers");
  assert.deepEqual(sent[0].body, {
    expected_rev: 3,
    artifact_rev: 2,
    answers: { env: "prod" },
  });
  assert.equal(ok.conflict, false);
  assert.equal(ok.server_rev, 4);
  assert.equal(ok.approved_by, undefined);
  assert.equal(ok.approval, undefined);

  await api.submitArtifactAnswers('art-form-1', {
    server_rev: 4, artifact_rev: 2, answers: {}, feedback: 'Neither option.', allow_partial: true,
    unanswered: ['forged'], human_confirmed: true,
  });
  assert.deepEqual(sent[1].body, {
    expected_rev: 4, artifact_rev: 2, answers: {}, feedback: 'Neither option.', allow_partial: true,
  });
  mode = "conflict";
  const conflict = await api.submitArtifactAnswers("art-form-1", {
    server_rev: 3,
    artifact_rev: 2,
    answers: { env: "prod" },
  });
  assert.equal(conflict.conflict, true);
  assert.equal(conflict.server_rev, 5);
});

test("a conflict without a revision number does not get an invented one", async () => {
  const fetchImpl = async () => makeJsonResponse(409, { error: "stale artifact_rev" });
  const api = createApiClient({ demoMode: false, getToken: () => "tok-human", fetchImpl });
  const conflict = await api.submitArtifactAnswers("art-form-1", { server_rev: 3, artifact_rev: 2, answers: {} });
  assert.deepEqual(conflict, { conflict: true, server_rev: null });
});

test("demo mode submitArtifactAnswers does not fake thread approval", async () => {
  const api = createApiClient({ demoMode: true });
  const before = (await api.listThreads()).find((t) => t.id === "t-form");
  assert.equal(before.record.approval.pending, true);
  assert.equal(before.record.approval.approved_by, null);

  const res = await api.submitArtifactAnswers("art-form-1", {
    server_rev: 1,
    artifact_rev: 1,
    answers: { target: "production", checks: ["Formal model TLC check"], confidence: 5, confirm: true },
  });
  assert.equal(res.conflict, false);
  assert.equal(res.server_rev, 2);

  const after = (await api.listThreads()).find((t) => t.id === "t-form");
  assert.equal(after.record.approval.approved_by, null);
  assert.equal(after.record.approval.pending, false);
  assert.equal(after.record.state.phase, "waiting_agent");
});

test("subscribeEvents requests /api/events/ticket and falls back to /api/events on 404", async () => {
  const openedUrls = [];
  const registeredEvents = [];
  class FakeEventSource {
    constructor(url) {
      this.url = url;
      this.closed = false;
      openedUrls.push(url);
      queueMicrotask(() => this.onopen?.());
    }
    addEventListener(name) {
      registeredEvents.push(name);
    }
    close() {
      this.closed = true;
    }
  }

  const waitUntil = async (pred, timeoutMs = 2_000) => {
    const end = Date.now() + timeoutMs;
    while (Date.now() < end) {
      if (pred()) return;
      await new Promise((r) => setTimeout(r, 5));
    }
    throw new Error(`condition not met in ${timeoutMs} ms`);
  };

  // Case 1: server returns ticket
  const apiTicket = createApiClient({
    demoMode: false,
    getToken: () => "tok-live",
    fetchImpl: async () => makeJsonResponse(200, { ticket: "tkt-123" }),
    EventSourceImpl: FakeEventSource,
  });
  let liveCursor = 0;
  const unsub1 = apiTicket.subscribeEvents({
    onLive: (c) => {
      liveCursor = c;
    },
  });
  await waitUntil(() => openedUrls.length >= 1 && liveCursor === 1);
  assert.equal(openedUrls[0], "/api/events?ticket=tkt-123&heartbeat=true");
  assert.equal(liveCursor, 1);
  assert.ok(registeredEvents.includes("peer_updated"), "SSE client must subscribe to peer_updated");
  assert.ok(registeredEvents.includes("resync"), "lost events must reload the lists");
  unsub1();

  // Case 2: ticket endpoint missing (404) -> fallback to /api/events
  const apiFallback = createApiClient({
    demoMode: false,
    getToken: () => "",
    fetchImpl: async () => makeJsonResponse(404, { error: "not found" }),
    EventSourceImpl: FakeEventSource,
  });
  const unsub2 = apiFallback.subscribeEvents({});
  await waitUntil(() => openedUrls.length >= 2);
  assert.equal(openedUrls[1], "/api/events?heartbeat=true");
  unsub2();

  // Case 3: auth rejected (401) -> reports authRequired (not offline) and does not open EventSource
  const offlineErrors = [];
  const authErrors = [];
  const apiDenied = createApiClient({
    demoMode: false,
    getToken: () => "bad-tok",
    fetchImpl: async () => makeJsonResponse(401, { error: "invalid token" }),
    EventSourceImpl: FakeEventSource,
  });
  const unsub3 = apiDenied.subscribeEvents({
    onOffline: (msg) => offlineErrors.push(msg),
    onAuthRequired: (msg) => authErrors.push(msg),
  });
  await waitUntil(() => authErrors.length >= 1);
  assert.equal(openedUrls.length, 2);
  assert.equal(offlineErrors.length, 0);
  assert.equal(authErrors.length, 1);
  assert.match(authErrors[0], /invalid token/i);
  unsub3();
});

test("subscribeEvents self-heals with fresh tickets on drop, avoids false offline flashes, and recovers cleanly", async () => {
  const waitUntil = async (pred, timeoutMs = 2_000) => {
    const end = Date.now() + timeoutMs;
    while (Date.now() < end) {
      if (pred()) return;
      await new Promise((r) => setTimeout(r, 5));
    }
    throw new Error(`condition not met in ${timeoutMs} ms`);
  };
  const sources = [];
  let ticketSeq = 0;

  class ControllableEventSource {
    constructor(url) {
      this.url = url;
      this.closed = false;
      this.listeners = {};
      sources.push(this);
    }
    addEventListener(name, fn) {
      this.listeners[name] = fn;
    }
    beat() {
      this.listeners.heartbeat?.({ type: "heartbeat", data: "{}" });
    }
    close() {
      this.closed = true;
    }
  }

  let failTicketsWithStatus = null;
  const api = createApiClient({
    demoMode: false,
    getToken: () => "tok-live",
    fetchImpl: async () => {
      if (failTicketsWithStatus !== null) {
        return makeJsonResponse(failTicketsWithStatus, { error: `status ${failTicketsWithStatus}` });
      }
      ticketSeq += 1;
      return makeJsonResponse(200, { ticket: `tkt-${ticketSeq}` });
    },
    EventSourceImpl: ControllableEventSource,
  });

  const events = [];
  const unsub = api.subscribeEvents({
    retryBaseMs: 15,
    retryMaxMs: 40,
    offlineAfterFailures: 3,
    stableAfterMs: 30,
    onConnecting: () => events.push(["connecting"]),
    onReconnecting: (_msg, count) => events.push(["reconnecting", count]),
    onLive: (cursor, meta) => events.push(["live", cursor, Boolean(meta?.reconnected)]),
    onOffline: (msg) => events.push(["offline", msg]),
    onAuthRequired: (msg) => events.push(["auth", msg]),
  });

  await waitUntil(() => sources.length >= 1);
  assert.equal(sources.length, 1);
  assert.equal(sources[0].url, "/api/events?ticket=tkt-1&heartbeat=true");
  sources[0].onopen();
  assert.deepEqual(events.at(-1), ["live", 1, false]);
  // The connect beat, then a later beat after the dwell, prove the stream.
  sources[0].beat();
  await waitUntil(() => {
    sources[0].beat();
    return unsub.isStable();
  });

  // 1. Transient drop #1: closes broken source, stays quiet (zero false Offline flash!), re-mints fresh tkt-2!
  sources[0].onerror();
  assert.equal(sources[0].closed, true, "broken EventSource must be closed immediately");
  assert.equal(events.some((e) => e[0] === "offline"), false, "first transient drop must not scream Offline");

  await waitUntil(() => sources.length >= 2);
  assert.equal(sources.length, 2, "must open fresh EventSource after backoff");
  assert.equal(sources[1].url, "/api/events?ticket=tkt-2&heartbeat=true", "must mint fresh ticket instead of reusing expired tkt-1");
  sources[1].onopen();
  assert.deepEqual(events.at(-1), ["live", 2, true]);
  sources[1].beat();
  await waitUntil(() => {
    sources[1].beat();
    return unsub.isStable();
  });

  // 2. Open-then-immediately-drop flap escalates backoff & reaches Offline instead of pinning at 600ms storm.
  sources[1].onerror(); // fail 1
  await waitUntil(() => sources.length >= 3);
  assert.equal(sources.length, 3);
  sources[2].onopen(); // opens briefly then drops before stableAfterMs
  sources[2].onerror(); // fail 2 -> reconnecting
  await waitUntil(() => sources.length >= 4);
  assert.equal(sources.length, 4);
  sources[3].onopen(); // opens briefly then drops before stableAfterMs
  sources[3].onerror(); // fail 3 -> offline!
  assert.ok(events.some((e) => e[0] === "reconnecting"), "must emit reconnecting on 2nd consecutive flap");
  assert.ok(events.some((e) => e[0] === "offline"), "must escalate to offline on 3rd consecutive flap");

  // 3. Server stabilizes and retryNow() recovers cleanly with fresh ticket + reconnected=true.
  failTicketsWithStatus = null;
  const countBeforeRetry = sources.length;
  unsub.retryNow();
  await waitUntil(() => sources.length > countBeforeRetry);
  const latest = sources.at(-1);
  assert.match(latest.url, /^\/api\/events\?ticket=tkt-\d+&heartbeat=true$/);
  latest.onopen();
  assert.equal(events.at(-1)[0], "live");
  assert.equal(events.at(-1)[2], true);

  // 4. Reconnect hitting 401 routes to onAuthRequired and stops retrying.
  failTicketsWithStatus = 401;
  const countBefore401 = sources.length;
  latest.onerror();
  await waitUntil(() => events.some((e) => e[0] === "auth"));
  assert.ok(events.some((e) => e[0] === "auth"), "401 on reconnect must emit authRequired");
  assert.equal(sources.length, countBefore401, "401 must stop opening new EventSource streams");

  unsub();
});

test("subscribeEvents replaces a stream that goes silent and reports it as a reconnect", async () => {
  const waitUntil = async (pred, timeoutMs = 2_000) => {
    const end = Date.now() + timeoutMs;
    while (Date.now() < end) {
      if (pred()) return;
      await new Promise((r) => setTimeout(r, 5));
    }
    throw new Error(`condition not met in ${timeoutMs} ms`);
  };
  const sources = [];
  class SilentEventSource {
    constructor(url) {
      this.url = url;
      this.closed = false;
      this.listeners = new Map();
      sources.push(this);
    }
    addEventListener(name, fn) {
      this.listeners.set(name, fn);
    }
    emit(name, data = "{}") {
      this.listeners.get(name)?.({ type: name, data });
    }
    close() {
      this.closed = true;
    }
  }
  let ticket = 0;
  const api = createApiClient({
    demoMode: false,
    getToken: () => "tok",
    fetchImpl: async () => makeJsonResponse(200, { ticket: "t" + ++ticket }),
    EventSourceImpl: SilentEventSource,
  });
  const live = [];
  const events = [];
  const status = [];
  const unsub = api.subscribeEvents({
    staleAfterMs: 80,
    stableAfterMs: 0,
    retryBaseMs: 10,
    retryMaxMs: 20,
    onLive: (cursor, meta) => live.push(Boolean(meta?.reconnected)),
    onEvent: (_payload, name) => events.push(name),
    onReconnecting: () => status.push("reconnecting"),
    onOffline: () => status.push("offline"),
  });
  await waitUntil(() => sources.length >= 1);
  sources[0].onopen();
  // Heartbeats keep the stream alive without waking the app.
  for (let i = 0; i < 4; i++) {
    await new Promise((r) => setTimeout(r, 40));
    sources[0].emit("heartbeat");
  }
  assert.equal(sources.length, 1, "a beating stream stays open");
  assert.deepEqual(events, [], "a heartbeat is not an app event");
  assert.ok(unsub.lastFrameAgeMs() < 80);

  // A suspended phone or a dropped NAT entry leaves an open stream that never errors.
  for (let waited = 0; sources.length < 2 && waited < 400; waited += 5) {
    await new Promise((r) => setTimeout(r, 5));
  }
  assert.equal(sources[0].closed, true, "the silent stream is closed");
  assert.equal(sources.length, 2, "a fresh stream replaces it");
  sources[1].onopen();
  assert.deepEqual(live, [false, true], "the replacement counts as a reconnect, so the app refreshes");

  // The replacement proves that it recovered before the next isolated failure.
  sources[1].emit("heartbeat");
  sources[1].emit("heartbeat");
  assert.ok(unsub.isStable());
  for (let waited = 0; sources.length < 3 && waited < 400; waited += 5) {
    await new Promise((r) => setTimeout(r, 5));
  }
  assert.equal(sources.length, 3);
  sources[2].onopen();
  assert.deepEqual(live, [false, true, true]);
  assert.deepEqual(status, [], "a single silent stream that recovers is not reported");

  // Streams that open and then stay silent again and again reach Reconnecting and Offline.
  for (let waited = 0; !status.includes("offline") && waited < 2000; waited += 5) {
    await new Promise((r) => setTimeout(r, 5));
  }
  assert.deepEqual(status.slice(0, 2), ["reconnecting", "offline"], "repeated silence is reported");
  unsub();
  assert.ok(sources.every(source => source.closed), "no stream stays open after unsubscribe");
});

test("streams that open but never send a frame still reach Offline", async () => {
  const sources = [];
  class OpenSilentSource {
    constructor(url) {
      this.url = url; this.closed = false; this.listeners = {}; sources.push(this);
      // Like the hub: open, one heartbeat at connect, then silence.
      queueMicrotask(() => { this.onopen?.(); this.listeners.heartbeat?.({ type: "heartbeat", data: "{}" }); });
    }
    addEventListener(name, fn) { this.listeners[name] = fn; }
    close() { this.closed = true; }
  }
  const api = createApiClient({
    demoMode: false, getToken: () => "tok",
    fetchImpl: async () => makeJsonResponse(200, { ticket: "t" }),
    EventSourceImpl: OpenSilentSource,
  });
  const status = [];
  const unsub = api.subscribeEvents({
    staleAfterMs: 60, stableAfterMs: 20, retryBaseMs: 5, retryMaxMs: 10,
    onReconnecting: () => status.push("reconnecting"),
    onOffline: () => status.push("offline"),
  });
  for (let waited = 0; !status.includes("offline") && waited < 3000; waited += 5) {
    await new Promise((r) => setTimeout(r, 5));
  }
  unsub();
  assert.ok(status.includes("offline"), "silent open streams must not reset the failure count: " + status.join(","));
  assert.ok(sources.every((s) => s.closed));
});

test("automatic retries keep the failure count, so flapping streams still reach Offline", async () => {
  const sources = [];
  class FlapSource {
    constructor(url) {
      this.url = url; this.closed = false; this.listeners = {}; sources.push(this);
      queueMicrotask(() => { this.onopen?.(); this.listeners.heartbeat?.({ type: "heartbeat", data: "{}" }); });
      setTimeout(() => { if (!this.closed) this.onerror?.(); }, 5);
    }
    addEventListener(name, fn) { this.listeners[name] = fn; }
    close() { this.closed = true; }
  }
  const api = createApiClient({
    demoMode: false, getToken: () => "tok",
    fetchImpl: async () => makeJsonResponse(200, { ticket: "t" }),
    EventSourceImpl: FlapSource,
  });
  const status = [];
  let unsub;
  unsub = api.subscribeEvents({
    staleAfterMs: 5000, stableAfterMs: 4000, retryBaseMs: 50, retryMaxMs: 100,
    // Like the app: a list refresh that succeeds asks the stream to try again at once.
    onReconnecting: () => { status.push("reconnecting"); queueMicrotask(() => unsub.retry()); },
    onOffline: () => status.push("offline"),
  });
  for (let waited = 0; !status.includes("offline") && waited < 3000; waited += 5) {
    await new Promise((r) => setTimeout(r, 5));
  }
  unsub();
  assert.ok(status.includes("offline"), "automatic retries must not reset failures: " + status.join(","));
});

test("a connect heartbeat that arrives late does not prove a stream", async () => {
  const sources = [];
  class LateBeatSource {
    constructor(url) {
      this.url = url; this.closed = false; this.listeners = {}; sources.push(this);
      queueMicrotask(() => this.onopen?.());
      // The first beat comes after the stable dwell, then the stream goes silent.
      setTimeout(() => { if (!this.closed) this.listeners.heartbeat?.({ type: "heartbeat", data: "{}" }); }, 30);
    }
    addEventListener(name, fn) { this.listeners[name] = fn; }
    close() { this.closed = true; }
  }
  const api = createApiClient({
    demoMode: false, getToken: () => "tok",
    fetchImpl: async () => makeJsonResponse(200, { ticket: "t" }),
    EventSourceImpl: LateBeatSource,
  });
  const status = [];
  const unsub = api.subscribeEvents({
    staleAfterMs: 80, stableAfterMs: 20, retryBaseMs: 5, retryMaxMs: 10,
    onReconnecting: () => status.push("reconnecting"),
    onOffline: () => status.push("offline"),
  });
  for (let waited = 0; !status.includes("offline") && waited < 3000; waited += 5) {
    await new Promise((r) => setTimeout(r, 5));
  }
  unsub();
  assert.ok(status.includes("offline"), "one late beat must not reset the failure count: " + status.join(","));
});

test("normalizeArtifact converts server ArtifactWithRevision payloads for form, diff, gallery, and markdown", () => {
  const form = normalizeArtifact(
    {
      artifact: { id: "a-form", slug: "deploy", title: "Deploy", kind: "form", server_rev: 2, current_rev: 3, private: false },
      revision: {
        rev: 3,
        body_text: "",
        payload: {
          description: "Pick target",
          media: [{ kind: "diagram", format: "mermaid", source: "flowchart LR\nA --> B" }],
          fields: [
            {
              id: "env",
              label: "Env",
              description: "Choose environment",
              media: [{ kind: "image", url: "/api/blobs/env.png", alt: "Env" }],
              type: "choice",
              required: true,
              options: ["staging", "prod"],
            },
          ],
        },
      },
    },
    {
      answersEnvelope: {
        server_rev: 2,
        answers: [{ artifact_rev: 3, via: "human", answers: { env: "prod" }, created_at: 1700000001 }],
      },
    },
  );
  assert.equal(form.id, "a-form");
  assert.equal(form.artifact_rev, 3);
  assert.equal(form.server_rev, 2);
  assert.equal(form.media.length, 1);
  assert.equal(form.media[0].kind, "diagram");
  assert.equal(form.fields[0].kind, "choice");
  assert.equal(form.fields[0].description, "Choose environment");
  assert.equal(form.fields[0].media.length, 1);
  assert.equal(form.answers.env, "prod");
  assert.equal(form.submittedAt, 1700000001);

  const diff = normalizeArtifact({
    artifact: { id: "a-diff", slug: "patch", title: "Patch", kind: "diff", server_rev: 0, current_rev: 1, private: false },
    revision: {
      rev: 1,
      body_text: "",
      payload: {
        files: [
          {
            old_path: "src/lib.rs",
            new_path: "src/lib.rs",
            hunks: [
              {
                id: "f0-h0",
                header: "@@ -1,2 +1,2 @@",
                review_state: "pending",
                lines: [
                  { kind: "context", text: "fn a() {" },
                  { kind: "removed", text: "old" },
                  { kind: "added", text: "new" },
                ],
              },
            ],
          },
        ],
      },
    },
    hunk_reviews: { "f0-h0": { state: "accepted" } },
  });
  assert.equal(diff.filePath, "src/lib.rs");
  assert.equal(diff.decisions["f0-h0"], "accepted");
  assert.deepEqual(
    diff.hunks[0].lines.map((l) => l.kind),
    ["ctx", "del", "add"],
  );

  const gal = normalizeArtifact({
    artifact: { id: "a-gal", slug: "icons", title: "Icons", kind: "gallery", server_rev: 0, current_rev: 1, private: false },
    revision: {
      rev: 1,
      body_text: "",
      payload: {
        items: [
          { id: "i1", title: "One", src: "https://example.org/1.png", decision: "picked" },
          { id: "i2", title: "Two", src: "https://example.org/2.png", decision: "removed" },
        ],
      },
    },
  });
  assert.equal(gal.items[0].picked, true);
  assert.equal(gal.items[1].removed, true);

  assert.equal(normalizeHunkAction("accepted"), "accept");
  assert.equal(normalizeHunkAction("rejected"), "reject");
  assert.equal(normalizeGalleryAction("picked"), "pick");
  assert.equal(normalizeGalleryAction("removed"), "remove");
});

test("live api client calls trash, revisions, device login, token admin, and server status endpoints", async () => {
  const requests = [];
  const fetchImpl = async (url, opts = {}) => {
    requests.push({
      url,
      method: opts.method || "GET",
      headers: opts.headers || {},
      body: opts.body ? JSON.parse(opts.body) : null,
    });
    if (url === "/api/trash") {
      return makeJsonResponse(200, { threads: [{ id: "t-old", trashed_at: 100, purge_at: 200 }], artifacts: [] });
    }
    if (url === "/api/threads/t-1/trash") {
      return makeJsonResponse(200, { ok: true, id: "t-1", trashed_at: 500, purge_at: 500 + 2592000 });
    }
    if (url === "/api/threads/t-1/restore") {
      return makeJsonResponse(200, { ok: true, id: "t-1" });
    }
    if (url === "/api/threads/t-1?now=1" && opts.method === "DELETE") {
      return makeJsonResponse(200, { ok: true, id: "t-1", purged: true });
    }
    if (url === "/api/artifacts/art-md/revisions") {
      return makeJsonResponse(200, {
        artifact_id: "art-md",
        current_rev: 2,
        revisions: [
          { rev: 1, body_text: "# v1", created_at: 100 },
          { rev: 2, body_text: "# v2", created_at: 200 },
        ],
      });
    }
    if (url === "/api/auth/devices") {
      return makeJsonResponse(200, {
        devices: [{ user_code: "AB12-CD", label: "cli", scope: "agent", created_at: 100, expires_at: 700 }],
      });
    }
    if (url === "/api/auth/device/approve") {
      return makeJsonResponse(200, { status: "approved", user_code: "AB12-CD" });
    }
    if (url === "/api/auth/device/deny") {
      return makeJsonResponse(200, { status: "denied", user_code: "XY99-ZZ" });
    }
    if (url === "/api/tokens" && (opts.method || "GET") === "GET") {
      return makeJsonResponse(200, [
        { id: "tok-1", scope: "human", label: "owner", principal_id: "owner", status: { status: "active" } },
      ]);
    }
    if (url === "/api/tokens" && opts.method === "POST") {
      return makeJsonResponse(201, {
        id: "tok-2",
        token: "pb_secret_once",
        scope: "agent",
        label: "bot",
        principal_id: "agent-bot",
        created_at: 300,
      });
    }
    if (url === "/api/tokens/tok-1" && opts.method === "DELETE") {
      return makeJsonResponse(200, { id: "tok-1", status: "revoked" });
    }
    if (url === "/api/admin/status") {
      return makeJsonResponse(200, {
        mode: "hub",
        version: "0.5.0",
        uptime_secs: 600,
        db_bytes: 65536,
        threads_total: 4,
        artifacts_total: 4,
        trash_total: 1,
        paintings_count: 147,
        push_enabled: false,
      });
    }
    return makeJsonResponse(404, { error: "not found" });
  };

  const api = createApiClient({ demoMode: false, getToken: () => "tok-human", fetchImpl });

  const trash = await api.listTrash();
  assert.equal(trash.threads.length, 1);

  const trashed = await api.trashThread("t-1");
  assert.equal(trashed.ok, true);
  assert.equal(requests[1].method, "POST");

  const restored = await api.restoreThread("t-1");
  assert.equal(restored.ok, true);

  const purged = await api.purgeThread("t-1");
  assert.equal(purged.purged, true);

  const revs = await api.getArtifactRevisions("art-md");
  assert.equal(revs.revisions.length, 2);

  const devs = await api.listPendingDevices();
  assert.equal(devs.devices[0].user_code, "AB12-CD");

  await api.approveDevice("AB12-CD", { scope: "agent" });
  await api.denyDevice("XY99-ZZ");

  const tokens = await api.listTokens();
  assert.equal(tokens.length, 1);

  const minted = await api.createToken({ scope: "agent", label: "bot", principal_id: "agent-bot" });
  assert.equal(minted.token, "pb_secret_once");

  const revoked = await api.revokeToken("tok-1");
  assert.equal(revoked.status, "revoked");

  const status = await api.getAdminStatus();
  assert.equal(status.mode, "hub");
  assert.equal(status.paintings_count, 147);
});

test("live api client falls back gracefully when admin status or trash returns 404 on older servers", async () => {
  const api = createApiClient({
    demoMode: false,
    getToken: () => "tok-human",
    fetchImpl: async () => makeJsonResponse(404, { error: "not found" }),
  });

  const status = await api.getAdminStatus();
  assert.equal(status, null);

  const trash = await api.listTrash();
  assert.deepEqual(trash, { threads: [], artifacts: [] });

  const revs = await api.getArtifactRevisions("art-1");
  assert.deepEqual(revs, { artifact_id: "art-1", current_rev: 1, revisions: [] });
});

test("demo mode supports trash, restore, purge, 2-revision report, device approval, and token lifecycle", async () => {
  const api = createApiClient({ demoMode: true });

  const revs = await api.getArtifactRevisions("art-report-1");
  assert.equal(revs.revisions.length, 2);
  assert.equal(revs.current_rev, 2);

  const beforeTrash = await api.listTrash();
  const initialTrashCount = beforeTrash.threads.length;

  await api.trashThread("t-report");
  const afterTrash = await api.listTrash();
  assert.equal(afterTrash.threads.length, initialTrashCount + 1);
  assert.equal((await api.listThreads()).some((t) => t.id === "t-report"), false);

  await api.restoreThread("t-report");
  assert.equal((await api.listThreads()).some((t) => t.id === "t-report"), true);

  await api.trashThread("t-report");
  await api.purgeThread("t-report");
  assert.equal((await api.listTrash()).threads.some((t) => t.id === "t-report"), false);

  const devs = await api.listPendingDevices();
  assert.ok(devs.devices.length >= 1);
  const code = devs.devices[0].user_code;
  await api.approveDevice(code);
  assert.equal((await api.listPendingDevices()).devices.some((d) => d.user_code === code), false);

  const created = await api.createToken({ scope: "read", label: "readonly-demo" });
  assert.ok(created.token.startsWith("pb_demo_"));
  const tokens = await api.listTokens();
  assert.ok(tokens.some((t) => t.id === created.id));
  await api.revokeToken(created.id);

  const status = await api.getAdminStatus();
  assert.equal(status.mode, "local");
  assert.ok(status.paintings_count > 0);
});

test("live api client calls password login, password status, password change, and activity endpoints", async () => {
  const requests = [];
  const fetchImpl = async (url, opts = {}) => {
    requests.push({
      url,
      method: opts.method || "GET",
      headers: opts.headers || {},
      body: opts.body ? JSON.parse(opts.body) : null,
    });
    if (url === "/api/auth/login") {
      return makeJsonResponse(200, {
        token: "pb_session_123",
        principal_id: "owner",
        via: "human",
        is_default_password: false,
      });
    }
    if (url === "/api/auth/password/status") {
      return makeJsonResponse(200, { configured: true, password_source: "stored", can_remove_password: true });
    }
    if (url === "/api/auth/password") {
      return makeJsonResponse(200, { ok: true, configured: true });
    }
    if (url === "/api/auth/password/remove") {
      return makeJsonResponse(200, { ok: true, configured: false, passwordless_lan: true });
    }
    if (url === "/api/activity") {
      return makeJsonResponse(200, {
        peers: [{ handle: "release-bot", status: "online" }],
        items: [{ id: "a1", kind: "send", from_handle: "release-bot", to_handle: "crucible-soak", body: "Ready" }],
      });
    }
    return makeJsonResponse(404, { error: "not found" });
  };

  const api = createApiClient({ demoMode: false, getToken: () => "tok-human", fetchImpl });

  const login = await api.loginWithPassword("old-secret-11", "web-browser");
  assert.equal(login.token, "pb_session_123");
  assert.equal(requests[0].url, "/api/auth/login");
  assert.deepEqual(requests[0].body, { password: "old-secret-11", label: "web-browser" });
  assert.equal(requests[0].headers.Authorization, undefined);

  const pwStatus = await api.getPasswordStatus();
  assert.equal(pwStatus.password_source, "stored");
  assert.equal(requests[1].headers.Authorization, "Bearer tok-human");

  await api.changePassword("old-secret-11", "new-secret-99");
  assert.deepEqual(requests[2].body, { current_password: "old-secret-11", new_password: "new-secret-99" });

  await api.changePassword("", "first-secret-77");
  assert.deepEqual(requests[3].body, { new_password: "first-secret-77" }, "a first password has no current password");

  const removed = await api.removePassword("new-secret-99");
  assert.equal(removed.configured, false);
  assert.equal(requests[4].url, "/api/auth/password/remove");
  assert.equal(requests[4].method, "POST");
  assert.deepEqual(requests[4].body, { current_password: "new-secret-99" });

  const act = await api.getActivity();
  assert.equal(act.items.length, 1);
  assert.equal(act.peers.length, 1);

  const olderApi = createApiClient({
    demoMode: false,
    getToken: () => "tok-human",
    fetchImpl: async () => makeJsonResponse(404, { error: "not found" }),
  });
  assert.equal(await olderApi.getPasswordStatus(), null);
  assert.equal(await olderApi.getActivity(), null);
});

test("demo mode supports password login/change lifecycle, delivery stage update, and rich activity fixtures", async () => {
  const api = createApiClient({ demoMode: true });

  assert.deepEqual(normalizePasswordStatus(await api.getPasswordStatus()), {
    passwordSource: "none", passwordlessLan: true, canRemovePassword: false,
  });
  await api.changePassword("", "fresh-secret-42");
  assert.deepEqual(normalizePasswordStatus(await api.getPasswordStatus()), {
    passwordSource: "stored", passwordlessLan: false, canRemovePassword: true,
  });

  await assert.rejects(() => api.loginWithPassword("wrong"), (err) => err.status === 401);
  const okLogin = await api.loginWithPassword("fresh-secret-42", "web-browser");
  assert.ok(okLogin.token.startsWith("pb_demo_"));
  await assert.rejects(() => api.changePassword("wrong", "fresh-secret-43"), (err) => err.status === 401);
  await assert.rejects(() => api.removePassword("wrong"), (err) => err.status === 401);

  await api.removePassword("fresh-secret-42");
  assert.equal((await api.getPasswordStatus()).configured, false);
  assert.ok((await api.loginWithPassword("", "web-browser")).token.startsWith("pb_demo_"));

  const act = await api.getActivity();
  assert.ok(act.peers.length >= 4);
  const handles = act.peers.map((p) => p.handle);
  assert.deepEqual(handles, ["release-bot", "crucible-soak", "postbox-ui", "docs-sync"]);
  assert.ok(act.items.some((i) => i.kind === "ask" && i.reply && i.latency_ms > 0));
  assert.ok(act.items.some((i) => i.kind === "send"));
  assert.ok(act.items.some((i) => i.kind === "claim"));
  assert.ok(act.items.some((i) => i.kind === "handoff"));
  assert.ok(act.items.some((i) => i.kind === "form_answered"));

  const submitted = await api.submitArtifactAnswers("art-form-1", {
    server_rev: 1,
    artifact_rev: 1,
    answers: { target: "staging", checks: ["Formal model TLC check"], confidence: 5, confirm: true },
  });
  assert.equal(submitted.delivery.stage, "sent");
});

test("an artifact made of files keeps its view and never carries its source into the page", () => {
  const view = { viewer: 'page', entry: 'index.html', base_url: '/a/cap/', files: [] };
  for (const kind of ['html', 'files']) {
    const artifact = normalizeArtifact({
      artifact: { id: 'page', title: 'Page', kind, current_rev: 2 }, view,
      revision: { rev: 1, kind, body_text: '<script>marker()</script>', rendered_html: '<p>old</p>' },
    });
    assert.equal(artifact.kind, kind);
    assert.deepEqual(artifact.view, view);
    assert.doesNotMatch(JSON.stringify(artifact), /marker|old/);
  }
});

test("normalizeArtifact preserves html, card, motion, dashboard tables/series, and timestamps; getThread fetches single threads", async () => {
  const htmlArt = normalizeArtifact({
    artifact: {
      id: "a-html",
      slug: "report-html",
      title: "HTML Audit",
      kind: "html",
      server_rev: 0,
      current_rev: 1,
      thread_id: null,
      author: "worker-1",
      author_handle: "audit-work",
      via: "agent",
      created_at: 1700000100,
      updated_at: 1700000200,
      private: true,
    },
    revision: {
      rev: 1,
      body_text: "<h1>Raw</h1><script>alert(1)</script>",
      rendered_html: "<h1>Raw</h1>",
      payload: {},
    },
  });
  assert.equal(htmlArt.kind, "html");
  assert.equal(htmlArt.thread_id, null);
  assert.equal(htmlArt.author, "audit-work");
  assert.equal(htmlArt.created_at, 1700000100);
  assert.equal(htmlArt.updated_at, 1700000200);

  const cardArt = normalizeArtifact({
    artifact: {
      id: "a-card",
      slug: "release-card",
      title: "Release Card",
      kind: "card",
      server_rev: 0,
      current_rev: 2,
      thread_id: null,
      author: "release-bot",
      via: "agent",
      private: false,
    },
    revision: {
      rev: 2,
      body_text: "Fallback summary",
      payload: { description: "Card summary", tags: ["release", "v1"] },
    },
  });
  assert.equal(cardArt.kind, "card");
  assert.equal(cardArt.description, "Card summary");
  assert.deepEqual(cardArt.tags, ["release", "v1"]);

  const motionArt = normalizeArtifact({
    artifact: {
      id: "a-motion",
      slug: "intro-motion",
      title: "Intro Animation",
      kind: "motion",
      server_rev: 0,
      current_rev: 1,
      thread_id: null,
      author: "motion-bot",
      via: "agent",
      private: true,
    },
    revision: {
      rev: 1,
      body_text: "",
      payload: {
        title: "Intro Animation",
        fps: 60,
        duration_ms: 1200,
        width: 1280,
        height: 720,
        tracks: [
          {
            id: "tr-1",
            target: "hero",
            property: "opacity",
            keyframes: [
              { time_ms: 0, value: 0, easing: "ease_out" },
              { time_ms: 1200, value: 1, easing: "linear" },
            ],
          },
        ],
      },
    },
  });
  assert.equal(motionArt.kind, "motion");
  assert.equal(motionArt.fps, 60);
  assert.equal(motionArt.duration_ms, 1200);
  assert.equal(motionArt.tracks.length, 1);

  const dashArt = normalizeArtifact({
    artifact: {
      id: "a-dash",
      slug: "metrics",
      title: "Metrics",
      kind: "dashboard",
      server_rev: 0,
      current_rev: 1,
      thread_id: null,
      private: true,
    },
    revision: {
      rev: 1,
      body_text: "",
      payload: {
        title: "Metrics",
        kpis: [{ id: "k1", label: "p95", value: 4.2, unit: "ms", delta: -0.5 }],
        tables: [
          { id: "tb1", title: "Lanes", columns: ["Lane", "Done"], rows: [["Core", 12]] },
          { id: "tb2", title: "Errors", columns: ["Code", "Count"], rows: [[500, 0]] },
        ],
        series: [
          { id: "s1", title: "Throughput", kind: "bar", points: [{ x: "Mon", y: 10 }, { x: "Tue", y: 20 }] },
        ],
      },
    },
  });
  assert.equal(dashArt.tables.length, 2);
  assert.equal(dashArt.series.length, 1);

  const seen = [];
  const liveApi = createApiClient({
    demoMode: false,
    getToken: () => "tok-human",
    fetchImpl: async (url) => {
      seen.push(url);
      if (url === "/api/threads/t-missing-from-list") {
        return makeJsonResponse(200, {
          id: "t-missing-from-list",
          slug: "deep-thread",
          title: "Deep Thread",
          record: { state: { phase: "inbox" }, approval: { pending: false, approved_by: null } },
        });
      }
      return makeJsonResponse(404, { error: "not found" });
    },
  });
  const fetchedThread = await liveApi.getThread("t-missing-from-list");
  assert.equal(fetchedThread.id, "t-missing-from-list");
  assert.equal(seen[0], "/api/threads/t-missing-from-list");
  await assert.rejects(() => liveApi.getThread("t-404"), (err) => err.status === 404);
});

test("subscribeEvents registers and dispatches federation_thread_handoff, ask_failed, and peer SSE events", async (t) => {
  const required = [
    "federation_thread_handoff",
    "ask_failed",
    "peer_send",
    "peer_ask",
    "peer_reply",
    "federation_peer_send",
    "federation_peer_ask",
    "federation_peer_reply",
  ];
  const sources = [];
  class FakeEventSource {
    constructor() {
      this.listeners = new Map();
      this.closed = false;
      sources.push(this);
      queueMicrotask(() => this.onopen?.());
    }
    addEventListener(name, fn) {
      this.listeners.set(name, fn);
    }
    close() {
      this.closed = true;
    }
  }
  const received = [];
  const api = createApiClient({
    demoMode: false,
    getToken: () => "tok-live",
    fetchImpl: async () => makeJsonResponse(200, { ticket: "tkt-fed" }),
    EventSourceImpl: FakeEventSource,
  });
  const stop = api.subscribeEvents({
    onEvent: (payload, type) => received.push({ type, payload }),
  });
  t.after(stop);
  await new Promise((resolve) => setImmediate(resolve));
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(sources.length, 1);
  for (const name of required) {
    const handler = sources[0].listeners.get(name);
    assert.equal(typeof handler, "function", `missing SSE listener for ${name}`);
    handler({ type: name, data: JSON.stringify({ kind: name, thread_id: name === "federation_thread_handoff" ? "t-fed-1" : null }) });
  }
  assert.deepEqual(received.map((entry) => entry.type), required);
  stop();
});

test("normalizeArtifact normalizes cross-kind older revisions using revision.kind instead of meta.kind", () => {
  const metaBase = {
    id: "art-cross",
    slug: "cross-kind",
    title: "Cross-kind artifact",
    server_rev: 3,
    current_rev: 2,
    thread_id: "t-1",
    private: true,
    author_handle: "worker",
    via: "agent",
  };

  // rev 1 diff when latest meta.kind is html (or card)
  for (const latestKind of ["html", "card", "motion"]) {
    const diffRev = normalizeArtifact({
      artifact: { ...metaBase, kind: latestKind },
      revision: {
        rev: 1,
        kind: "diff",
        payload: {
          files: [{
            new_path: "src/lib.rs",
            hunks: [{ id: "h1", header: "@@ -1 +1 @@", lines: [{ kind: "added", text: "ok()" }] }],
          }],
        },
      },
      hunk_reviews: { h1: { state: "accepted" } },
    });
    assert.equal(diffRev.kind, "diff", `latest ${latestKind}`);
    assert.equal(diffRev.filePath, "src/lib.rs");
    assert.equal(diffRev.hunks.length, 1);
    assert.equal(diffRev.hunks[0].lines[0].kind, "add");
    assert.equal(diffRev.decisions.h1, "accepted");
  }

  // rev 1 form when latest meta.kind is html
  const formRev = normalizeArtifact({
    artifact: { ...metaBase, kind: "html" },
    revision: {
      rev: 1,
      kind: "form",
      payload: { description: "Pick one", fields: [{ id: "q1", type: "choice", label: "Choice", options: ["a", "b"] }] },
    },
  }, {
    answersEnvelope: {
      server_rev: 5,
      answers: [{ artifact_rev: 1, via: "human", answers: { q1: "a" }, created_at: 1700000000 }],
    },
  });
  assert.equal(formRev.kind, "form");
  assert.equal(formRev.fields.length, 1);
  assert.equal(formRev.fields[0].kind, "choice");
  assert.deepEqual(formRev.answers, { q1: "a" });

  // rev 1 gallery when latest meta.kind is markdown
  const galleryRev = normalizeArtifact({
    artifact: { ...metaBase, kind: "markdown" },
    revision: {
      rev: 1,
      kind: "gallery",
      payload: { items: [{ id: "g1", title: "Shot 1", decision: "picked" }] },
    },
  });
  assert.equal(galleryRev.kind, "gallery");
  assert.equal(galleryRev.items.length, 1);
  assert.equal(galleryRev.items[0].picked, true);

  // rev 1 dashboard when latest meta.kind is html
  const dashRev = normalizeArtifact({
    artifact: { ...metaBase, kind: "html" },
    revision: {
      rev: 1,
      kind: "dashboard",
      payload: {
        kpis: [{ label: "p95", value: 4.2, unit: "ms" }],
        tables: [{ id: "t1", title: "Runs", columns: ["Name"], rows: [["a"]] }],
      },
    },
  });
  assert.equal(dashRev.kind, "dashboard");
  assert.equal(dashRev.kpis[0].value, "4.2 ms");
  assert.equal(dashRev.tables.length, 1);

  // rev 1 card when latest meta.kind is html
  const cardRev = normalizeArtifact({
    artifact: { ...metaBase, kind: "html" },
    revision: {
      rev: 1,
      kind: "card",
      payload: { description: "Brief card", tags: ["release"] },
    },
  });
  assert.equal(cardRev.kind, "card");
  assert.equal(cardRev.description, "Brief card");
  assert.deepEqual(cardRev.tags, ["release"]);

  // rev 1 motion when latest meta.kind is html
  const motionRev = normalizeArtifact({
    artifact: { ...metaBase, kind: "html" },
    revision: {
      rev: 1,
      kind: "motion",
      payload: { fps: 30, duration_ms: 800, width: 640, height: 360, tracks: [{ id: "tr1" }] },
    },
  });
  assert.equal(motionRev.kind, "motion");
  assert.equal(motionRev.fps, 30);
  assert.equal(motionRev.tracks.length, 1);
});
