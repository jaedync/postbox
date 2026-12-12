import assert from "node:assert/strict";
import { once } from "node:events";
import http from "node:http";
import test from "node:test";
import { PostboxWatcher } from "../src/client.mjs";

async function fixture(t, handler) {
  const server = http.createServer(handler);
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const watcher = new PostboxWatcher({
    baseUrl: "http://127.0.0.1:" + server.address().port,
    selfPrincipal: "worker",
    backoff: { baseDelayMs: 1, maxDelayMs: 5 },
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
