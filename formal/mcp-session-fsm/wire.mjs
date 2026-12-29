// Node 26.13.1 _http_client.js:630-633,1089-1153. Observe requests before
// socket assignment. Match by socket, not arrival order: two health checks can
// be outstanding on different sockets with exactly the same method and path.
import assert from "node:assert/strict";
import { channel } from "node:diagnostics_channel";
import { once } from "node:events";
import { createServer } from "node:http";
import { setImmediate as turn } from "node:timers/promises";

const created = channel("http.client.request.created");
export const drain = async () => { await turn(); await turn(); };

export async function openHub() {
  const server = createServer();
  const traffic = [];
  let origin = "probe";
  let generation = () => 0;
  const pending = kind => traffic.filter(r => r.kind === kind && !r.finished);
  const receive = ({ request }) => {
    if (request.getHeader("host") !== addr) return;
    const name = request.path.split("/").at(-1);
    const kind = name === "healthz" ? origin : name;
    const arrived = Promise.withResolvers();
    const item = { kind, generation: generation(), request, arrived };
    item.closed = new Promise(resolve => request.once("close", () => {
      item.finished = true;
      resolve();
    }));
    traffic.push(item);
  };
  server.on("request", (req, res) => {
    const item = traffic.find(r => !r.finished && !r.seen && r.request.socket?.localPort === req.socket.remotePort);
    assert.ok(item, "unexpected HTTP request: " + req.url);
    item.seen = true;
    req.resume();
    res.setHeader("Connection", "close");
    item.arrived.resolve(res);
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const addr = "127.0.0.1:" + server.address().port;
  created.subscribe(receive);

  async function reply(kind, status = 200, index = 0) {
    const item = pending(kind).at(index);
    assert.ok(item, "missing request: " + kind);
    const res = await item.arrived.promise;
    if (status === "reset") res.socket.destroy();
    // daemon.mjs:1199-1201. The live probe also exercises a native deadline.
    else if (status === "timeout") item.request.emit("timeout");
    else {
      res.statusCode = status;
      res.end(JSON.stringify(kind === "register" && status === 200
        ? { address: "reader-" + item.generation, handle: String(item.generation) } : {}));
    }
    await item.closed;
    await drain();
  }

  return {
    addr, traffic, pending, reply,
    observe(read) { generation = read; },
    dial(start) {
      origin = "dial";
      try { return start(); } finally { origin = "probe"; }
    },
    async close() {
      created.unsubscribe(receive);
      server.closeAllConnections();
      await new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
    },
  };
}

// Node timers.js:123-181 and internal/timers.js:653-691. A one-shot loses
// its slot on firing. A repeating callback keeps it until clearInterval.
export function scheduler(readGeneration) {
  const timers = new Set();
  const add = repeat => (callback, ms) => {
    const timer = { callback, ms, generation: readGeneration(), repeat, ref: true,
      unref() { this.ref = false; return this; } };
    timers.add(timer);
    return timer;
  };
  const clear = timer => timers.delete(timer);
  const active = repeat => [...timers].filter(t => t.repeat === repeat);
  return {
    setTimeout: add(false), clearTimeout: clear, setInterval: add(true), clearInterval: clear,
    active,
    fire(repeat) {
      const [timer] = active(repeat);
      assert.ok(timer, "timer absent");
      if (!repeat) clear(timer);
      timer.callback();
    },
  };
}
