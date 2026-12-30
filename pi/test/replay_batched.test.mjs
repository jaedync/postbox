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

function overflow() {
  let state = transitionReplay(initialReplay(0), { type: "OPEN", cursor: "0" }).state;
  const delivered = [];
  function step(event) {
    const result = transitionReplay(state, event);
    state = result.state;
    delivered.push(...result.ready.map(e => e.seq));
    return state;
  }
  for (let seq = 1; seq <= 129; seq++) step({ type: "FRAME", payload: reply(seq) });
  assert.equal(state.through, 129);
  assert.equal(state.spilled, true);
  return { step, delivered };
}

const page = (start, count, hasMore) => ({
  type: "BATCH", events: Array.from({ length: count }, (_, i) => reply(start + i)),
  lastSeq: start + count - 1, hasMore,
});

for (const first of ["DRAIN", "BATCH"]) {
  for (const second of ["DRAIN", "BATCH"]) {
    test("all 129 spilled frames survive stale " + first + " then " + second, () => {
      const { step, delivered } = overflow();
      const stale = type => step({ type, events: [], lastSeq: 0, hasMore: false });
      const one = stale(first);
      const two = stale(second);
      step({ type: "FRAME", payload: reply(130) });
      step(page(1, 100, true));
      const final = step(page(101, 30, false));
      assert.deepEqual(delivered, Array.from({ length: 130 }, (_, i) => i + 1));
      for (const state of [one, two]) {
        assert.equal(state.phase, "Replaying");
        assert.equal(state.spilled, true);
        assert.equal(state.through, 129);
      }
      assert.equal(final.phase, "Live");
    });
  }
}

for (const type of ["BATCH", "DRAIN"]) {
  test("R1: a stale " + type + " cannot rewind the spill cursor", () => {
    const { step } = overflow();
    step(page(1, 100, true));
    const stale = () => step({ type, events: [], lastSeq: 0, hasMore: false });
    assert.equal(stale().after, 100);
    step(page(101, 100, true));
    assert.equal(stale().after, 200);
    assert.equal(step(page(201, 1, false)).phase, "Live");
  });

  for (const reset of [true, false]) {
    test("R1: spilled " + type + (reset ? " rebases on reset" : " backs off on stale pages"), { timeout: 5000 }, async t => {
      let stream, first, attempts = 0, delays = 0;
      const seen = [], warnings = [];
      const respond = res => {
        if (attempts > (reset ? 1 : 3)) {
          res.end(JSON.stringify({ events: page(1, 129, false).events, last_seq: 129, has_more: false }));
          return;
        }
        const cursor = { cursor_reset: reset, last_seq: reset ? 5 : 0 };
        if (type === "DRAIN") res.writeHead(408).end(JSON.stringify({ ...cursor, timeout: true }));
        else res.end(JSON.stringify({ ...cursor, events: [], has_more: false }));
        if (reset) sendSse(stream, reply(6));
      };
      const watcher = await fixture(t, (req, res) => {
        if (req.url === "/api/events") { stream = res; return sse(res, 0); }
        if (++attempts > 1) return respond(res);
        first = res;
        for (let seq = 1; seq <= 129; seq++) sendSse(stream, reply(seq));
      }, { backoff: { baseDelayMs: 1, get maxDelayMs() { ++delays; return 5; } } });
      watcher.on("event", e => { if (e.seq === 129) respond(first); });
      watcher.on("replay_error", err => warnings.push(err.message));
      const done = new Promise(resolve => watcher.on("reply", e => {
        seen.push(e.seq);
        if (e.seq === (reset ? 6 : 129)) resolve();
      }));
      watcher.subscribe({ target: { thread_id: "topic" }, since: 0, once: false });
      watcher.start();
      await done;
      assert.equal(attempts, reset ? 1 : 4);
      assert.equal(warnings.length, reset ? 0 : 1);
      if (!reset) assert.ok(delays >= 3, "each stale response must use backoff");
      assert.deepEqual(seen, reset ? [6] : Array.from({ length: 129 }, (_, i) => i + 1));
    });
  }
}

for (const fault of ["refused", "unordered", "no progress"]) {
  test("spill recovery after " + fault + " replay response", { timeout: 5000 }, async t => {
    let stream, first;
    const requests = [], seen = [], errors = [];
    const watcher = await fixture(t, (req, res) => {
      const url = new URL(req.url, "http://localhost");
      if (url.pathname === "/api/events") {
        stream = res;
        return sse(stream, 0);
      }
      const since = Number(url.searchParams.get("since"));
      requests.push(since);
      if (requests.length === 1) {
        first = res;
        for (let i = 1; i <= 129; i++) sendSse(stream, reply(i));
        return;
      }
      const events = Array.from({ length: Math.min(100, 130 - since) }, (_, i) => reply(since + i + 1));
      res.end(JSON.stringify({ events, last_seq: events.at(-1).seq, has_more: since === 0 }));
    });
    watcher.on("event", ev => {
      if (ev.seq !== 129) return;
      if (fault === "refused") first.writeHead(403).end();
      else first.end(JSON.stringify({ events: fault === "unordered" ? [reply(2), reply(1)] : [],
        last_seq: fault === "unordered" ? 129 : 0, has_more: true }));
    });
    watcher.on("replay_error", err => { errors.push(err.message); sendSse(stream, reply(130)); });
    const complete = new Promise(resolve => watcher.on("reply", ev => {
      seen.push(ev.seq);
      if (ev.seq === 130) resolve();
    }));
    watcher.subscribe({ target: { thread_id: "topic" }, since: 0, once: false });
    watcher.start();
    await complete;
    assert.equal(errors.length, 1);
    assert.deepEqual(requests, [0, 0, 100]);
    assert.deepEqual(seen, Array.from({ length: 130 }, (_, i) => i + 1));
  });
}

test("a late frame already covered by a spill page cannot repeat in the final snapshot", () => {
  const { step, delivered } = overflow();
  step(page(1, 100, true));
  step(page(101, 100, true));
  step({ type: "FRAME", payload: reply(130) });
  step(page(201, 1, false));
  assert.deepEqual(delivered, Array.from({ length: 201 }, (_, i) => i + 1));
});

test("spill replay waits for a final snapshot past the overlap and emits the suffix once", () => {
  const { step, delivered } = overflow();
  step({ type: "FRAME", payload: reply(130) });
  step(page(1, 100, true));
  const overlap = step(page(101, 100, true));
  assert.equal(overlap.phase, "Replaying");
  assert.equal(overlap.spilled, true);
  assert.equal(overlap.after, 200);
  assert.deepEqual(overlap.pending, []);
  assert.equal(step(page(201, 1, false)).phase, "Live");
  assert.deepEqual(delivered, Array.from({ length: 201 }, (_, i) => i + 1));
});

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
