import assert from "node:assert/strict";
import { once } from "node:events";
import http from "node:http";
import test from "node:test";
import { PostboxClient } from "../src/client.mjs";
import { readReplayPage } from "../src/replay.mjs";
import { validateToolParams } from "../src/tools.mjs";

async function scriptedWait(t, page) {
  let now = 0;
  t.mock.method(Date, "now", () => now);
  const requests = [];
  const server = http.createServer((req, res) => {
    const params = new URL(req.url, "http://localhost").searchParams;
    const ms = Number(params.get("timeout_ms"));
    requests.push([params.get("since"), ms]);
    now += ms;
    const answer = page(requests.length);
    res.writeHead(answer.matched ? 200 : 408);
    res.end(JSON.stringify(answer));
  }).listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => server.close());
  const client = new PostboxClient({ baseUrl: "http://127.0.0.1:" + server.address().port });
  return { requests, client };
}

test("an endless Pi wait carries cursors, reset and loss to a peer failure", async t => {
  const { client, requests } = await scriptedWait(t, i => {
    if (i === 1) return { timeout: true, last_seq: 0, cursor_reset: true, missed: 4 };
    if (i < 17) return { timeout: true, last_seq: i - 1 };
    return { matched: true, failed: true, event: { seq: 16, kind: "ask_failed", reason: "peer_stale" } };
  });
  const reply = await client.waitForReply({ askId: "a", since: 99 });
  assert.equal(reply.event?.reason, "peer_stale");
  assert.equal(reply.failed, true);
  assert.equal(reply.missed, 4);
  assert.equal(reply.cursor_reset, true);
  assert.deepEqual(requests, Array.from({ length: 17 }, (_, i) => [String(i ? i - 1 : 99), 25_000]));
});

test("Pi uses the remaining time, including the last partial slice", async t => {
  const { client, requests } = await scriptedWait(t, i => ({ matched: false, timeout: true, last_seq: i }));
  const result = await client.waitForReply({ threadId: "t", timeoutMs: 315_001 });
  assert.equal(result.last_seq, 13);
  assert.equal(result.timeout, true);
  assert.deepEqual(requests.at(-1), ["12", 15_001]);
  assert.equal(requests[0][0], null);
  await assert.rejects(client.waitForReply({ threadId: "t", timeoutMs: -1 }), /timeoutMs/);
});

test("a reply after the explicit Pi deadline does not acknowledge a match", async t => {
  const { client } = await scriptedWait(t, () => {
    // Deliver after the final slice, before the HTTP transport timeout.
    t.mock.method(Date, "now", () => 1_001);
    return { matched: true, event: { seq: 10, kind: "thread_reply" } };
  });
  const result = await client.waitForReply({ threadId: "t", since: 9, timeoutMs: 1_000 });
  assert.deepEqual(result, { matched: false, timeout: true, last_seq: 9 });
});

test("Pi carries the highest verified sequence until a reset, under mixed slice results", async t => {
  let seed = 42;
  const pick = n => (seed = (seed * 48271) % 2147483647) % n;
  const cursors = [];
  let cursor = 0;
  const { client, requests } = await scriptedWait(t, i => {
    cursors.push(String(cursor));
    if (i === 64) return { matched: true, event: { seq: cursor + 1, kind: "thread_reply" } };
    const reset = pick(5) === 0;
    const last = pick(100);
    cursor = reset ? last : Math.max(cursor, last);
    return { matched: false, timeout: true, last_seq: last, cursor_reset: reset };
  });
  const result = await client.waitForReply({ threadId: "t", since: 0 });
  assert.equal(result.event.seq, cursor + 1);
  assert.deepEqual(requests.map(([since]) => since), cursors);
});

test("Pi rejects malformed timeouts instead of looping", async t => {
  const { client } = await scriptedWait(t, () => ({ timeout: true, last_seq: -1 }));
  await assert.rejects(client.waitForReply({ threadId: "t", timeoutMs: 10 }), /invalid/i);
});

test("Pi asks allow long deadlines but reject unsafe integers", () => {
  const args = { to: "worker", text: "Ready?", timeout_ms: 900_000 };
  assert.equal(validateToolParams("postbox_ask", args).timeout_ms, args.timeout_ms);
  assert.throws(() => validateToolParams("postbox_ask", { ...args, timeout_ms: 2 ** 53 }));
});

test("replay gives each request 15 seconds", async t => {
  const timeout = t.mock.method(AbortSignal, "timeout");
  t.mock.method(globalThis, "fetch", async () => Response.json({ events: [], last_seq: 1, has_more: false }));
  await readReplayPage("http://localhost", null, new AbortController().signal, {});
  assert.equal(timeout.mock.calls[0].arguments[0], 15_000);
});

test("Pi lists all attachment pages, filters unrelated rows and stops on a legacy page", async () => {
  const client = new PostboxClient({ baseUrl: "http://localhost" });
  const pages = [];
  client.httpJson = async (_, path) => {
    const query = new URL(path, client.baseUrl).searchParams;
    assert.equal(query.get("thread_id"), "t");
    const offset = Number(query.get("offset"));
    pages.push(offset);
    if (offset === 200) return { artifacts: [{ id: "last", thread_id: "t" }] };
    return { artifacts: Array.from({ length: 200 }, (_, i) => ({ id: String(i), thread_id: i ? "t" : "other" })),
      has_more: true, next_offset: 200 };
  };
  assert.equal((await client.listThreadArtifacts("t")).at(-1).id, "last");
  assert.deepEqual(pages, [0, 200]);
  client.httpJson = async () => ({ artifacts: [], has_more: true, next_offset: 0 });
  await assert.rejects(client.listThreadArtifacts("t"), /offset/);
});
