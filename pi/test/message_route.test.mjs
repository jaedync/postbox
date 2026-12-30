import test from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";

import registerPostboxExtension from "../src/index.mjs";
import { HOST_EVENT, ROUTE_EVENT } from "../src/message_route.mjs";
import { memoryClient } from "./helpers/memory_client.mjs";

/** Pi's extension bus runs its handlers before `emit` returns. */
function bus() {
  const emitter = new EventEmitter();
  return { emit: (name, data) => void emitter.emit(name, data), on: (name, handler) => { emitter.on(name, handler); return () => emitter.off(name, handler); } };
}

async function session({ events = bus(), owned = [], mode = "print" } = {}) {
  const tools = [];
  const notes = [];
  const hooks = new Map();
  const pi = {
    registerTool: (tool) => tools.push(tool), registerCommand() {}, on: (event, hook) => hooks.set(event, hook), events,
    getAllTools: () => [...owned.map((name) => ({ name })), ...tools],
  };
  const client = memoryClient();
  registerPostboxExtension(pi, { client });
  const start = () => hooks.get("session_start")({}, { mode, ui: { notify: (text) => notes.push(text) } });
  await start();
  return { tools, notes, client, events, start, stop: () => hooks.get("session_shutdown")(), named: (name) => tools.filter((tool) => tool.name === name) };
}

test("without a host Postbox has the message tool, one time", async () => {
  const { named, client, start } = await session();
  await start();
  assert.equal(named("message").length, 1);
  const result = await named("message")[0].execute("c", { to: "mira@op", text: "Hi." });
  assert.match(result.content[0].text, /^Sent to dev-2/);
  assert.equal(client.names().at(-1), "send");
  assert.equal((await session({ events: undefined })).named("message").length, 1, "a Pi without the bus");
});

test("a host keeps the message tool and sends the rest through the route", async () => {
  const events = bus();
  events.on(HOST_EVENT, (asked) => { asked.host = "pi-extras"; });
  const { named, client, start, stop } = await session({ events });
  assert.equal(named("message").length, 0);
  const request = { routes: [] };
  events.emit(ROUTE_EVENT, request);
  const [route] = request.routes;
  assert.equal(route.name, "postbox");
  assert.match(route.to, /another session/);
  assert.match((await route.send({ to: "mira@op", text: "Hi." })).text, /^Sent to dev-2/);
  await assert.rejects(route.send({ to: "scot", text: "x" }, { extra: ["scout"] }), /Near it: scout\./);
  assert.deepEqual(client.names().filter((name) => name === "send"), ["send"]);
  await stop();
  const routes = () => {
    const asked = { routes: [] };
    events.emit(ROUTE_EVENT, asked);
    return asked.routes.length;
  };
  assert.equal(routes(), 0, "an ended session takes no messages");
  await start();
  await start();
  assert.equal(routes(), 1, "a session that starts again takes them one time");
});

test("another extension with a message tool does not hide the one of Postbox", async () => {
  const { named, notes } = await session({ owned: ["message"] });
  assert.equal(named("message").length, 0);
  assert.equal(named("postbox_message").length, 1);
  assert.match(notes[0], /postbox_message/);
});
