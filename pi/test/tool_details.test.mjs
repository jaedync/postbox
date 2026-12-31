import test from "node:test";
import assert from "node:assert/strict";

import { createMailbox } from "../src/mailbox.mjs";
import { createMessageTool, createPostboxTools } from "../src/tools.mjs";
import { memoryClient } from "./helpers/memory_client.mjs";

// A live subscription handle, as index.mjs returns it: methods and a getter.
function liveHandle(spec) {
  let phase = "Active";
  return {
    id: "sub-7",
    target: spec.target,
    since: spec.since,
    once: spec.once,
    get state() {
      return { phase, lastSeq: spec.since };
    },
    unsubscribe() {
      phase = "Cancelled";
      return true;
    },
  };
}

function toolsWith(client) {
  const options = { subscribeReply: (spec) => liveHandle(spec) };
  return Object.fromEntries([createMessageTool(createMailbox(client, options)), ...createPostboxTools(client, options)].map((t) => [t.name, t]));
}

test("the details of each tool survive structuredClone, and hold no live subscription", async () => {
  const client = memoryClient();
  const topic = client.addThread({ title: "Topic" });
  const tools = toolsWith(client);
  const calls = [
    ["message", { to: "dev-2", text: "x" }], ["message", { to: "#infra", text: "x" }], ["message", { to: topic.id, text: "x" }], ["message", { to: ["dev-2", "dev-3"], text: "x" }],
    ["postbox_read", {}], ["postbox_read", { what: "#infra" }], ["postbox_read", { what: "Topic" }], ["postbox_read", { search: "Topic" }],
    ["publish", { title: "Ship?", fields: [{ label: "Go?" }] }], ["publish", { title: "Page", text: "x" }],
  ];
  for (const [name, params] of calls) {
    const result = await tools[name].execute("c", params);
    assert.equal(result.isError, undefined, `${name} ${JSON.stringify(result)}`);
    assert.doesNotMatch(JSON.stringify(structuredClone(result.details)), /sub-7/);
  }
});
