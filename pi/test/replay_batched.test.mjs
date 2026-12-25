import assert from "node:assert/strict";
import { once } from "node:events";
import http from "node:http";
import test from "node:test";
import { PostboxWatcher } from "../src/client.mjs";
import { initialReplay, transitionReplay } from "../src/replay.mjs";

function reply(seq, actor = "peer") {
  return { kind: "thread_reply", seq, actor, thread_id: "topic", body: "reply " + seq };
}

function sse(res, seq) {
  res.writeHead(200, { "Content-Type": "text/event-stream", "X-Postbox-Cursor": String(seq) });
  res.write(":connected\n\n");
}

function sendSse(res, event) {
  res.write("id: " + event.seq + "\ndata: " + JSON.stringify(event) + "\n\n");
}

async function fixture(t, handler, options = {}) {
  const server = http.createServer(handler);
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const watcher = new PostboxWatcher({
    baseUrl: "http://127.0.0.1:" + server.address().port,
    selfPrincipal: "worker",
    backoff: { baseDelayMs: 1, maxDelayMs: 5 },
    ...options,
  });
  t.after(() => {
    watcher.stop();
    server.close();
    server.closeAllConnections();
  });
  return watcher;
}

test("B21: transitionReplay BATCH advances across pages and deduplicates live overlap", () => {
  let state = transitionReplay(initialReplay(0), { type: "OPEN", cursor: "5" }).state;
  assert.equal(state.phase, "Replaying");

  // Buffer a live SSE frame at seq 6 while replaying.
  state = transitionReplay(state, { type: "FRAME", payload: reply(6) }).state;

  // Page 1: seqs 1..3 with hasMore = true -> stays Replaying, emits [1, 2, 3].
  let step = transitionReplay(state, {
    type: "BATCH",
    events: [reply(1), reply(2), reply(3)],
    lastSeq: 3,
    hasMore: true,
  });
  assert.equal(step.state.phase, "Replaying");
  assert.equal(step.state.after, 3);
  assert.deepEqual(step.ready.map((e) => e.seq), [1, 2, 3]);

  // Page 2: seqs 4..6 overlapping pending seq 6 -> transitions to Live, deduplicates seq 6!
  step = transitionReplay(step.state, {
    type: "BATCH",
    events: [reply(4), reply(5), reply(6)],
    lastSeq: 6,
    hasMore: false,
  });
  assert.equal(step.state.phase, "Live");
  assert.deepEqual(step.ready.map((e) => e.seq), [4, 5, 6]);
});

test("B21: PostboxWatcher replays 30 missed events in 1 batched HTTP request", { timeout: 5000 }, async (t) => {
  const history = Array.from({ length: 30 }, (_, i) => reply(i + 1));
  const replayRequests = [];
  const watcher = await fixture(t, (req, res) => {
    const url = new URL(req.url, "http://localhost");
    if (url.pathname === "/api/events") return sse(res, 30);
    if (url.pathname === "/api/events/replay") {
      const since = Number(url.searchParams.get("since"));
      const limit = Number(url.searchParams.get("limit") || "100");
      replayRequests.push({ since, limit });
      const matching = history.filter((e) => e.seq > since);
      const slice = matching.slice(0, limit);
      const hasMore = matching.length > limit;
      const lastSeq = hasMore ? slice[slice.length - 1].seq : 30;
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ events: slice, last_seq: lastSeq, has_more: hasMore }));
      return;
    }
    res.writeHead(404).end();
  });

  watcher.start();
  await once(watcher, "state");
  const seen = [];
  const done = new Promise((resolve) => {
    watcher.on("reply", (ev) => {
      seen.push(ev.seq);
      if (seen.length === 30) resolve();
    });
  });
  watcher.subscribe({ target: { thread_id: "topic" }, since: 0, once: false });
  await done;

  assert.equal(replayRequests.length, 1, "30 missed events must replay in 1 batched HTTP RTT");
  assert.equal(replayRequests[0].since, 0);
  assert.equal(replayRequests[0].limit, 100);
  assert.deepEqual(seen, history.map((e) => e.seq));
});

test("B21: PostboxWatcher handles multi-page batched replay with live SSE overlap", { timeout: 5000 }, async (t) => {
  const history = Array.from({ length: 25 }, (_, i) => reply(i + 1));
  let stream;
  const replayRequests = [];
  const watcher = await fixture(t, (req, res) => {
    const url = new URL(req.url, "http://localhost");
    if (url.pathname === "/api/events") {
      stream = res;
      return sse(res, 25);
    }
    if (url.pathname === "/api/events/replay") {
      const since = Number(url.searchParams.get("since"));
      replayRequests.push(since);
      // Force pages of 10 events max from server side.
      const matching = history.filter((e) => e.seq > since);
      const slice = matching.slice(0, 10);
      const hasMore = matching.length > 10;
      const lastSeq = hasMore ? slice[slice.length - 1].seq : 25;
      if (replayRequests.length === 1 && stream) {
        // Live event 26 arrives while replay is mid-flight!
        sendSse(stream, reply(26));
      }
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ events: slice, last_seq: lastSeq, has_more: hasMore }));
      return;
    }
    res.writeHead(404).end();
  });

  watcher.start();
  await once(watcher, "state");
  const seen = [];
  const done = new Promise((resolve) => {
    watcher.on("reply", (ev) => {
      seen.push(ev.seq);
      if (ev.seq === 26) resolve();
    });
  });
  watcher.subscribe({ target: { thread_id: "topic" }, since: 0, once: false });
  await done;

  assert.deepEqual(replayRequests, [0, 10, 20]);
  assert.deepEqual(seen, Array.from({ length: 26 }, (_, i) => i + 1));
});

test("B21: PostboxWatcher falls back cleanly to /api/wait on legacy hubs returning 404", { timeout: 5000 }, async (t) => {
  const history = [reply(1), reply(2), reply(3)];
  let replay404Count = 0;
  let waitCount = 0;
  const watcher = await fixture(t, (req, res) => {
    const url = new URL(req.url, "http://localhost");
    if (url.pathname === "/api/events") return sse(res, 3);
    if (url.pathname === "/api/events/replay") {
      replay404Count++;
      res.writeHead(404).end();
      return;
    }
    if (url.pathname === "/api/wait") {
      waitCount++;
      const since = Number(url.searchParams.get("since"));
      const next = history.find((e) => e.seq > since);
      if (next) {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ matched: true, event: next }));
      } else {
        res.writeHead(408, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ timeout: true, last_seq: 3 }));
      }
      return;
    }
    res.writeHead(404).end();
  });

  watcher.start();
  await once(watcher, "state");
  const seen1 = [];
  const done1 = new Promise((resolve) => {
    watcher.on("reply", (ev, sub) => {
      if (sub.id === sub1.id) {
        seen1.push(ev.seq);
        if (seen1.length === 3) resolve();
      }
    });
  });
  const sub1 = watcher.subscribe({ target: { thread_id: "topic" }, since: 0, once: false });
  await done1;
  assert.equal(replay404Count, 1, "must probe /api/events/replay only once before falling back");
  assert.equal(waitCount, 3);
  assert.deepEqual(seen1, [1, 2, 3]);

  // A second subscription must go directly to /api/wait without probing /api/events/replay again.
  const seen2 = [];
  const done2 = new Promise((resolve) => {
    watcher.on("reply", (ev, sub) => {
      if (sub.id === sub2.id) {
        seen2.push(ev.seq);
        if (seen2.length === 3) resolve();
      }
    });
  });
  const sub2 = watcher.subscribe({ target: { thread_id: "topic" }, since: 0, once: false });
  await done2;
  assert.equal(replay404Count, 1, "legacy fallback must stay cached on the watcher");
  assert.deepEqual(seen2, [1, 2, 3]);
});
