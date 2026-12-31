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

/** `atStart`: an extension that loads after Postbox acts in its own session_start. */
async function session({ events = bus(), owned = [], mode = "print", atStart } = {}) {
  const tools = [];
  const notes = [];
  const hooks = new Map();
  const pi = {
    registerTool: (tool) => { if (!tools.some(({ name }) => name === tool.name)) tools.push(tool); }, registerCommand() {}, on: (event, hook) => hooks.set(event, hook), events,
    getAllTools: () => [...owned.map((name) => ({ name })), ...tools],
  };
  const client = memoryClient();
  registerPostboxExtension(pi, { client });
  const start = async () => {
    const ctx = { mode, ui: { notify: (text) => notes.push(text) } };
    await hooks.get("session_start")({}, ctx);
    await atStart?.(pi);
    await hooks.get("before_agent_start")({}, ctx);
  };
  await start();
  return { tools, notes, client, events, start, named: (name) => tools.filter((tool) => tool.name === name) };
}

test("without a host Postbox has the message tool, one time", async () => {
  const { named, client, start } = await session();
  await start();
  assert.equal(named("message").length, 1);
  const result = await named("message")[0].execute("c", { to: "dev-2", text: "Hi." });
  assert.match(result.content[0].text, /^Sent to pi-infra-0002@op/);
  assert.equal(client.names().at(-1), "send");
  assert.equal((await session({ events: undefined })).named("message").length, 1, "a Pi without the bus");
});

test("a host keeps the message tool and sends the rest through the route", async () => {
  const events = bus();
  events.on(HOST_EVENT, (asked) => { asked.host = "pi-extras"; });
  const { named, client } = await session({ events });
  assert.equal(named("message").length, 0);
  const request = { routes: [] };
  events.emit(ROUTE_EVENT, request);
  const [route] = request.routes;
  assert.equal(route.name, "postbox");
  assert.match(route.to, /^another session/);
  const quiet = { routes: [], listening: false };
  events.emit(ROUTE_EVENT, quiet);
  assert.match(quiet.routes[0].to, /^a "#channel"/, "a subagent has no address of its own");
  assert.match((await route.send({ to: "dev-2", text: "Hi." })).text, /^Sent to pi-infra-0002@op/);
  await assert.rejects(route.send({ to: "scot", text: "x" }, { extra: ["scout"] }), /Names near it: scout\./);
  assert.deepEqual(client.names().filter((name) => name === "send"), ["send"]);
});

test("an extension that adds its own message tool at the start of the session keeps it", async () => {
  // pi-extras from before the route does this, also when it loads after Postbox. Pi keeps the first tool with a name.
  const own = { name: "message", label: "to subagents" };
  const { named } = await session({ atStart: (pi) => pi.registerTool(own) });
  assert.deepEqual(named("message"), [own]);
  assert.match(named("postbox_message")[0].description, /where a text of Postbox says message/);
});

test("another extension with a message tool does not hide the one of Postbox", async () => {
  const { named, notes } = await session({ owned: ["message"] });
  assert.equal(named("message").length, 0);
  assert.equal(named("postbox_message").length, 1);
  assert.match(notes[0], /postbox_message/);
});
