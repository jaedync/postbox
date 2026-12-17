import test from "node:test";
import assert from "node:assert/strict";

import { createPostboxTools } from "../src/tools.mjs";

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
  return Object.fromEntries(
    createPostboxTools(client, { subscribeReply: (spec) => liveHandle(spec) }).map((t) => [t.name, t]),
  );
}

const client = {
  principal: "agent-test",
  async postMessage(threadId, body) {
    return { id: "msg-1", thread_id: threadId, kind: body.kind, body: body.body };
  },
  async sendCommand() {
    return { event_seq: 41, next: { state: { phase: "inbox" } }, deliveries: [] };
  },
};

test("postbox_subscribe_reply details survive structuredClone (Pi clones every tool result)", async () => {
  const tools = toolsWith(client);
  const res = await tools.postbox_subscribe_reply.execute("c1", { artifact_id: "art-1", since: 3 });
  assert.equal(res.isError, undefined);
  const cloned = structuredClone(res.details);
  assert.deepEqual(cloned.subscription, {
    id: "sub-7",
    target: { kind: "artifact", artifact_id: "art-1" },
    since: 3,
    once: true,
    phase: "Active",
  });
});

test("postbox_ask_human details survive structuredClone", async () => {
  const tools = toolsWith(client);
  const res = await tools.postbox_ask_human.execute("c2", { thread_id: "thr-1", prompt: "Ship?" });
  assert.equal(res.isError, undefined);
  const cloned = structuredClone(res.details);
  assert.equal(cloned.subscription.id, "sub-7");
  assert.deepEqual(cloned.subscription.target, { kind: "human_thread", thread_id: "thr-1" });
  assert.equal(cloned.subscription.since, 41);
});
