import assert from "node:assert/strict";
import { once } from "node:events";
import http from "node:http";
import test from "node:test";
import { PostboxWatcher, transitionReplySubscription } from "../src/client.mjs";
import { initialReplay, readReplayPage, transitionReplay } from "../src/replay.mjs";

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

function sse(res, seq) {
  res.writeHead(200, { "Content-Type": "text/event-stream", "X-Postbox-Cursor": String(seq) });
  res.write(":connected\n\n");
}

function send(res, event) {
  res.write("id: " + event.seq + "\ndata: " + JSON.stringify(event) + "\n\n");
}

test("an idle disconnect retains the stream's initial cursor, even at zero", { timeout: 5000 }, async (t) => {
  const cursors = [];
  const watcher = await fixture(t, (req, res) => {
    cursors.push(req.headers["last-event-id"]);
    sse(res, 0);
    if (cursors.length === 1) res.end();
    else send(res, { kind: "thread_reply", seq: 1, thread_id: "topic" });
  });
  const received = once(watcher, "event");
  watcher.start();
  await received;
  assert.deepEqual(cursors, [undefined, "0"]);
});

function reply(seq, actor = "peer") {
  return { kind: "thread_reply", seq, actor, thread_id: "topic", body: "reply " + seq };
}

function answer(res, event) {
  res.writeHead(200, { "Content-Type": "application/json" });
  res.end(JSON.stringify({ matched: true, event }));
}

const target = { thread_id: "topic" };

test("live replies cannot overtake earlier matches or cancel a replay", { timeout: 5000 }, async (t) => {
  const history = [
    { kind: "thread_read", thread_id: "topic", seq: 1 },
    reply(2, "worker"), reply(3), reply(5), reply(6),
  ];
  const blocked = [];
  let stream;
  const watcher = await fixture(t, (req, res) => {
    if (req.url === "/api/events") {
      stream = res;
      return sse(res, 5);
    }
    const since = Number(new URL(req.url, "http://localhost").searchParams.get("since"));
    if (since === 0) {
      blocked.push(res);
      if (blocked.length === 2) send(stream, reply(6));
      return;
    }
    const event = history.find((ev) => ev.seq > since);
    if (event) return answer(res, event);
    res.writeHead(408).end(JSON.stringify({ timeout: true, last_seq: 6 }));
  });
  watcher.start();
  await once(watcher, "state");
  const one = watcher.subscribe({ target, since: 0 });
  const many = watcher.subscribe({ target, since: 0, once: false });
  const seen = [];
  const finished = new Promise((resolve) => {
    watcher.on("reply", (event, sub) => {
      seen.push([sub.id, event.seq]);
      if (seen.some(([id, seq]) => id === many.id && seq === 6) && seen.some(([id]) => id === one.id)) resolve();
    });
  });
  await once(watcher, "event");
  for (const res of blocked) answer(res, history[0]);
  await finished;
  assert.deepEqual(seen.filter(([id]) => id === one.id).map(([, seq]) => seq), [3]);
  assert.deepEqual(seen.filter(([id]) => id === many.id).map(([, seq]) => seq), [3, 5, 6]);
});

test("replay is private to the requesting subscription", { timeout: 5000 }, async (t) => {
  const watcher = await fixture(t, (req, res) => {
    if (req.url === "/api/events") return sse(res, 4);
    answer(res, reply(4));
  });
  watcher.start();
  await once(watcher, "state");
  const liveOnly = watcher.subscribe({ target });
  const replay = watcher.subscribe({ target, since: 1 });
  const ids = [];
  watcher.on("reply", (_, sub) => ids.push(sub.id));
  await once(watcher, "reply");
  assert.deepEqual(ids, [replay.id]);
  assert.equal(liveOnly.state.phase, "Active");
});

test("stop before the socket opens leaves no unhandled request error", async (t) => {
  const watcher = await fixture(t, (_, res) => sse(res, 0));
  for (let i = 0; i < 3; i++) {
    watcher.start();
    watcher.stop();
  }
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(watcher.state.kind, "Disconnected");
});

test("a reset from a delayed wait preserves lower live sequences", { timeout: 5000 }, async (t) => {
  let stream;
  let wait;
  const watcher = await fixture(t, (req, res) => {
    if (req.url === "/api/events") {
      stream = res;
      return sse(res, 0);
    }
    wait = res;
    send(stream, reply(1));
  });
  const first = once(watcher, "event");
  watcher.start();
  await once(watcher, "state");
  const sub = watcher.subscribe({ target, since: 500 });
  await first;
  const matched = once(watcher, "reply");
  wait.writeHead(408).end(JSON.stringify({ timeout: true, cursor_reset: true, last_seq: 0 }));
  const [event] = await matched;
  assert.equal(event.seq, 1);
  assert.deepEqual(sub.state, { phase: "Delivered", seq: 1 });
});

test("a transient replay error retries the same cursor before accepting live replies", { timeout: 5000 }, async (t) => {
  const cursors = [];
  const watcher = await fixture(t, (req, res) => {
    if (req.url === "/api/events") return sse(res, 13);
    const params = new URL(req.url, "http://localhost").searchParams;
    cursors.push([params.get("since"), params.get("replies_only")]);
    if (cursors.length === 1) return res.writeHead(503).end();
    answer(res, reply(12));
  });
  watcher.subscribe({ target, since: 10 });
  const matched = once(watcher, "reply");
  watcher.start();
  const [event] = await matched;
  assert.deepEqual(cursors, [["10", "true"], ["10", "true"]]);
  assert.equal(event.seq, 12);
});

test("a long replay failure keeps an older reply ahead of newer live replies", { timeout: 5000 }, async (t) => {
  let stream;
  const cursors = [];
  const watcher = await fixture(t, (req, res) => {
    if (req.url === "/api/events") {
      stream = res;
      return sse(res, 13);
    }
    const since = new URL(req.url, "http://localhost").searchParams.get("since");
    cursors.push(since);
    if (cursors.length === 1) send(stream, reply(14));
    if (cursors.length === 12) send(stream, reply(15));
    if (cursors.length <= 12) return res.writeHead(503).end();
    if (since === "10") return answer(res, reply(12));
    res.writeHead(408).end(JSON.stringify({ timeout: true, last_seq: 15 }));
  });
  const errors = [];
  watcher.on("replay_error", (err, id) => errors.push([id, err.message]));
  const seen = [];
  watcher.on("reply", (event, sub) => seen.push([sub.id, event.seq]));
  const one = watcher.subscribe({ target, since: 10 });
  const many = watcher.subscribe({ target, since: 10, once: false });
  const cancelled = watcher.subscribe({ target, since: 10, once: false });
  watcher.on("event", ({ seq }) => { if (seq === 14) cancelled.unsubscribe(); });
  const finished = new Promise((resolve) => watcher.on("reply", () => {
    if (seen.some(([id]) => id === one.id) && seen.some(([id, seq]) => id === many.id && seq === 15)) resolve();
  }));
  watcher.start();
  await finished;
  const of = (sub) => seen.filter(([id]) => id === sub.id).map(([, seq]) => seq);
  assert.deepEqual(of(one), [12]);
  assert.deepEqual(of(many), [12, 14, 15]);
  assert.deepEqual(of(cancelled), []);
  assert.ok(errors.filter(([id]) => id === many.id).length <= 1, "one outage gives one report");
});

for (const status of [408, 200]) {
  test(`a proxy page with status ${status} during an outage does not let a newer reply go first`, { timeout: 5000 }, async (t) => {
    let stream;
    let asked = 0;
    const watcher = await fixture(t, (req, res) => {
      if (req.url === "/api/events") {
        stream = res;
        return sse(res, 13);
      }
      asked++;
      if (asked === 1) send(stream, reply(14));
      if (asked <= 2) return res.writeHead(503).end();
      if (asked <= 6) return res.writeHead(status, { "content-type": "text/html" }).end("<html>gateway</html>");
      answer(res, reply(12));
    });
    const seen = [];
    watcher.on("reply", (event) => seen.push(event.seq));
    watcher.on("replay_error", () => {});
    const matched = once(watcher, "reply");
    watcher.subscribe({ target, since: 10 });
    watcher.start();
    await matched;
    assert.deepEqual(seen, [12]);
  });
}

test("a cancelled replay cannot consume the next subscription", { timeout: 5000 }, async (t) => {
  let stream;
  let wait;
  const watcher = await fixture(t, (req, res) => {
    if (req.url === "/api/events") {
      stream = res;
      return sse(res, 2);
    }
    wait = res;
    send(stream, reply(3));
  });
  watcher.start();
  await once(watcher, "state");
  const sub = watcher.subscribe({ target, since: 1 });
  await once(watcher, "event");
  assert.equal(sub.unsubscribe(), true);
  const next = watcher.subscribe({ target });
  const matched = once(watcher, "reply");
  answer(wait, reply(2));
  send(stream, reply(4));
  const [event, owner] = await matched;
  assert.equal(owner.id, next.id);
  assert.equal(event.seq, 4);
  assert.equal(sub.state.phase, "Cancelled");
});

test("replay and live overlap agree with a sorted journal across 500 schedules", () => {
  let seed = 0x2638;
  const rand = (limit) => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return seed % limit;
  };
  for (let run = 0; run < 500; run++) {
    const cut = rand(50);
    const journal = Array.from({ length: cut + rand(310) + 1 }, (_, i) => reply(i + 1));
    const since = rand(cut + 1);
    let state = initialReplay(since);
    let sub = { phase: "Active", lastSeq: since };
    const events = [];
    const advance = (event) => {
      const out = transitionReplay(state, event);
      state = out.state;
      for (const { seq } of out.ready) {
        const step = transitionReplySubscription(sub, { type: "MATCH", seq }, false);
        sub = step.state;
        if (step.emit) events.push(seq);
      }
    };
    advance({ type: "OPEN", cursor: run % 3 ? String(cut) : null });
    let live = cut;
    let page = since;
    while (live < journal.length || state.phase === "Replaying") {
      if (live < journal.length && (run % 7 === 0 || state.phase === "Live" || rand(3))) {
        advance({ type: "FRAME", payload: journal[live++] });
      } else if (page < journal.length) {
        advance({ type: "PAGE", payload: journal[page++] });
      } else {
        advance({ type: "DRAIN" });
      }
    }
    assert.deepEqual(events, journal.slice(since).map((e) => e.seq), "schedule " + run);
  }
});

test("disconnect between the handshake and the reset frame uses the rebased header", { timeout: 5000 }, async (t) => {
  const cursors = [];
  const watcher = await fixture(t, (req, res) => {
    cursors.push(req.headers["last-event-id"]);
    if (cursors.length === 1) {
      sse(res, 500);
      res.end();
    } else if (cursors.length === 2) {
      sse(res, 0);
      res.end();
    } else {
      sse(res, 0);
      send(res, reply(1));
    }
  });
  const sub = watcher.subscribe({ target, once: false });
  const ready = once(watcher, "event");
  const resets = [];
  watcher.on("cursor_reset", (seq) => resets.push(seq));
  watcher.start();
  await ready;
  assert.deepEqual(cursors, [undefined, "500", "0"]);
  assert.deepEqual(resets, [0]);
  assert.equal(sub.state.lastSeq, 1);
});

test("an early answer during a reset rebases the subscription before matching", { timeout: 5000 }, async (t) => {
  let stream;
  const watcher = await fixture(t, (req, res) => {
    if (req.url === "/api/events") {
      stream = res;
      return sse(res, 0);
    }
    res.writeHead(200).end(JSON.stringify({ matched: true, cursor_reset: true, event: reply(1) }));
  });
  watcher.start();
  await once(watcher, "state");
  const seen = [];
  watcher.on("reply", (event) => seen.push(event.seq));
  watcher.subscribe({ target, since: 500, once: false });
  await Promise.race([once(watcher, "reply"), once(watcher, "replay_error")]);
  const received = once(watcher, "event");
  send(stream, reply(2));
  await received;
  assert.deepEqual(seen, [1, 2]);
});

test("an older timeout cannot discard a live suffix beyond the queue limit", () => {
  let state = transitionReplay(initialReplay(0), { type: "OPEN", cursor: "0" }).state;
  const events = [];
  const step = (event) => {
    const out = transitionReplay(state, event);
    state = out.state;
    for (const ev of out.ready) events.push(ev.seq);
  };
  for (let seq = 1; seq <= 130; seq++) step({ type: "FRAME", payload: reply(seq) });
  step({ type: "DRAIN", lastSeq: 0 });
  for (let seq = 1; seq <= 130 && state.phase === "Replaying"; seq++) {
    step({ type: "PAGE", payload: reply(seq) });
  }
  assert.equal(state.phase, "Live");
  assert.deepEqual(events, Array.from({ length: 130 }, (_, i) => i + 1));
});

test("a page outlasts an outage that nobody asked to hear about", { timeout: 5000 }, async (t) => {
  let requests = 0;
  const server = http.createServer((req, res) => {
    if (++requests <= 4) return res.writeHead(503).end();
    res.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify({ events: [], last_seq: 7, has_more: false }));
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => server.close());
  const url = `http://127.0.0.1:${server.address().port}/`;
  const page = await readReplayPage(url, null, t.signal, { baseDelayMs: 1, maxDelayMs: 2 });
  assert.equal(page.last_seq, 7);
});

test("a truncated page retries without advancing the cursor", { timeout: 5000 }, async (t) => {
  let pages = 0;
  const watcher = await fixture(t, (req, res) => {
    if (req.url === "/api/events") return sse(res, 8);
    if (++pages === 1) return res.writeHead(200).end('{"matched":');
    answer(res, reply(8));
  });
  watcher.subscribe({ target, since: 7 });
  const finished = Promise.race([once(watcher, "reply"), once(watcher, "replay_error")]);
  watcher.start();
  const [event] = await finished;
  assert.equal(event.seq, 8);
  assert.equal(pages, 2);
});

test("a reset header and its control frame denote one journal change", { timeout: 5000 }, async (t) => {
  const requests = [];
  let stream;
  const watcher = await fixture(t, (req, res) => {
    if (new URL(req.url, "http://localhost").pathname === "/api/events") {
      stream = res;
      return sse(res, 0);
    }
    requests.push(new URL(req.url, "http://localhost").searchParams.get("since"));
    answer(res, reply(1));
  }, { since: 500 });
  watcher.subscribe({ target, since: 500, once: false });
  const seen = [];
  watcher.on("reply", (event) => seen.push(event.seq));
  const finished = Promise.race([once(watcher, "reply"), once(watcher, "replay_error")]);
  watcher.start();
  await finished;
  assert.deepEqual(requests, ["0"]);
  const last = new Promise((resolve) => watcher.on("event", (ev) => { if (ev.seq === 2) resolve(); }));
  send(stream, { kind: "resync", reason: "cursor_reset", seq: 0, head_seq: 0 });
  send(stream, reply(1));
  send(stream, reply(2));
  await last;
  assert.deepEqual(seen, [1, 2]);
});

test("a stream replay gap reports the loss and still delivers the retained event", { timeout: 5000 }, async (t) => {
  const watcher = await fixture(t, (_, res) => {
    sse(res, 0);
    res.write('event: resync\ndata: {"kind":"resync","missed":7}\n\n');
    send(res, reply(8));
  });
  watcher.subscribe({ target });
  const warnings = [];
  watcher.on("replay_error", (err) => warnings.push(err.message));
  const match = once(watcher, "reply");
  watcher.start();
  const [event] = await match;
  assert.equal(event.seq, 8);
  assert.equal(warnings.length, 1);
  assert.match(warnings[0], /7/);
});
