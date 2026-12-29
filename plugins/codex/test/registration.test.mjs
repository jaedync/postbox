import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { EventEmitter } from "node:events";
import { setImmediate as flush } from "node:timers/promises";

import { createMcpRequestHandler } from "../mcp/server.mjs";

// Hold requests at the transport boundary so two heartbeats can finish in either order.
async function registeredSession(t) {
  const live = new Set();
  t.mock.method(globalThis, "setInterval", (tick) => {
    live.add(tick);
    return tick;
  });
  t.mock.method(globalThis, "clearInterval", (tick) => live.delete(tick));
  const pending = [];
  t.mock.method(http, "request", (url, options, receive) => {
    const req = new EventEmitter();
    req.write = () => true;
    req.end = () => {
      const respond = (statusCode) => {
        const res = Object.assign(new EventEmitter(), { statusCode });
        receive(res);
        res.emit("end");
      };
      if (url.pathname === "/api/peers/disconnect") return respond(200);
      pending.push({
        path: url.pathname,
        respond,
        reset: () => req.emit("error", Object.assign(new Error("reset"), { code: "ECONNRESET" })),
      });
    };
    return req;
  });
  const take = (route) => {
    const request = pending.shift();
    assert.equal(request?.path, "/api/peers/" + route);
    return request;
  };
  const handler = createMcpRequestHandler({
    env: {},
    parentCmdlines: [],
    peer: "test@host",
    ensureConnection: () => ({ serverUrl: "http://hub.invalid" }),
    reconnectBaseMs: 60_000,
    reconnectMaxMs: 60_000,
  });
  t.after(() => handler.shutdown());
  await handler({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} });
  await flush();
  take("register").respond(200);
  await flush();
  assert.equal(live.size, 1);
  const [tick] = live;
  return { handler, live, tick, pending, take };
}

async function overlappingHeartbeats(t) {
  const { handler, live, tick, pending, take } = await registeredSession(t);
  tick();
  tick();
  const stale = take("heartbeat");
  take("heartbeat").respond(403);
  await flush();
  const registration = take("register");
  return { handler, live, stale, tick, pending, registration, take };
}

test("a stale connection loss cannot interrupt a new registration", async (t) => {
  const { handler, live, stale, registration } = await overlappingHeartbeats(t);
  stale.reset();
  await flush();
  const during = [handler.getSession().registration, live.size];
  registration.respond(200);
  await flush();
  assert.deepEqual(during, ["Registering", 0]);
  assert.equal(handler.getSession().registration, "Online");
  assert.equal(live.size, 1);
});

test("old heartbeat ticks and errors cannot change a new registration on the same connection", async (t) => {
  const { handler, live, stale, tick, pending, registration, take } = await overlappingHeartbeats(t);
  registration.respond(200);
  await flush();
  tick();
  stale.reset();
  await flush();
  assert.equal(handler.getSession().registration, "Online");
  assert.equal(pending.length, 0);
  assert.equal(live.size, 1);
  const [current] = live;
  current();
  take("heartbeat").reset();
  await flush();
  assert.equal(handler.getSession().registration, "Backoff");
  assert.equal(live.size, 0);
});

test("a tool can retry a 403 after a heartbeat already restored the same connection", async (t) => {
  const { handler, tick, pending, take } = await registeredSession(t);
  const result = handler({
    jsonrpc: "2.0", id: 2, method: "tools/call",
    params: { name: "postbox_send", arguments: { to: "other", text: "hello" } },
  });
  await flush();
  const first = take("send");
  tick();
  take("heartbeat").respond(403);
  await flush();
  take("register").respond(200);
  await flush();
  first.respond(403);
  await flush();
  take("send").respond(200);
  assert.equal((await result).result.isError, undefined);
  assert.equal(pending.length, 0);
});

test("shutdown during re-registration leaves no active heartbeat", async (t) => {
  const { handler, live, stale, registration } = await overlappingHeartbeats(t);
  const activeDuringRegistration = live.size;
  const closed = handler.shutdown();
  stale.respond(403);
  registration.respond(200);
  await closed;
  assert.equal(activeDuringRegistration, 0);
  assert.equal(handler.getSession().registration, "Closed");
  assert.equal(live.size, 0);
});
