import test from "node:test";
import assert from "node:assert/strict";

import { PostboxHttpError } from "../src/client.mjs";
import { createPublisher, textKind } from "../src/publisher.mjs";
import { memoryClient } from "./helpers/memory_client.mjs";

function setup(options = {}) {
  const client = memoryClient();
  const watches = [];
  const publisher = createPublisher(client, { subscribeReply: (watch) => watches.push(watch), channelOf: async () => "infra", ...options });
  return { client, watches, publish: (input) => publisher.publish(input, { cwd: "/repo" }) };
}
const upload = (client) => client.calls.findLast(([name]) => name.startsWith("publish"))[1];
const actions = (client) => client.calls.filter(([name]) => name === "sendCommand").map(([, , action]) => action);
const question = { title: "Release", text: "Two ways.", fields: [{ label: "Which one?", options: ["A", "B"] }] };

test("a form asks the owner in one call: no claim by the agent, and the answer comes back", async () => {
  const { client, watches, publish } = setup();
  const { text, details } = await publish(question);
  const [thread] = client.threads.values();
  assert.deepEqual(thread.record, { state: { phase: "inbox" }, approval: { pending: true } });
  assert.deepEqual(actions(client), ["claim", "ask_human"]);
  assert.equal(client.placements[thread.id], "infra");
  assert.deepEqual(watches, [{ target: { kind: "human_thread", thread_id: thread.id, artifact_id: details.artifact.id }, since: 40, once: false }]);
  assert.equal(text, `Asked the owner: "Release" in #infra: https://hub.example/a/${details.artifact.id}\nThe answers come to you as a message, also when you are idle.`);
  assert.deepEqual(upload(client).payload, { description: "Two ways.", fields: [{ type: "choice", id: "which_one", label: "Which one?", options: ["A", "B"] }] });
  assert.equal(details.asks, true);
});

test("a wrong form is refused before anything is on the hub", async () => {
  const { client, publish } = setup();
  await assert.rejects(publish({ title: "x", fields: [{ label: "Pick", type: "choice" }] }), /needs "options"/);
  await assert.rejects(publish({ ...question, to: "#nowhere" }), /has no channel/);
  assert.deepEqual(client.names().filter((name) => name !== "httpJson" && name !== "listPeers"), []);
});

test("a form goes on the named thread, or gets its own when that thread takes no question", async () => {
  const { client, publish } = setup();
  const free = client.addThread({ title: "Free" });
  assert.match((await publish({ ...question, to: free.id })).text, /^Asked the owner: "Release" on "Free": /);
  assert.equal(free.record.approval.pending, true);
  const inbox = { state: { phase: "inbox" }, approval: {} };
  const asked = { state: { phase: "inbox" }, approval: { pending: true } };
  const busy = { state: { phase: "working", owner: "pi-dev-0003@op" }, approval: {} };
  for (const record of [inbox, asked, busy]) {
    const named = client.addThread({ title: "Named", record });
    const { text, details } = await publish({ ...question, to: named.id });
    assert.match(text, /^Asked the owner: "Release" in #infra: .*\n"Named" takes no question now, so the form has its own thread\.\n/);
    assert.notEqual(details.artifact.thread_id, named.id);
    assert.equal(client.threads.get(details.artifact.thread_id).record.approval.pending, true, "the question is open");
    assert.equal(named.record, record);
  }
});

test("the result says which answer is an approval", async () => {
  const { publish } = setup();
  assert.match((await publish({ fields: [{ label: "Go?", type: "confirm" }] })).text, /\nOnly an answer with "gate: approved" is an approval\.$/);
  assert.doesNotMatch((await publish(question)).text, /approval/);
});

test("the link stays in the result when a later step fails", async () => {
  const { client, publish } = setup();
  client.send = async () => { throw new TypeError("fetch failed"); };
  const sent = await publish({ title: "Report", text: "x", to: "dev-2" });
  assert.equal(sent.text, `Published "Report": https://hub.example/a/${sent.details.artifact.id}\nThe link did not go out: No receipt for the message to dev-2 (mira, online, infra, op), so it can be there already: fetch failed`);
  client.sendCommand = async () => { throw new PostboxHttpError(500, "disk full"); };
  const form = await publish(question);
  assert.match(form.text, /^Published "Release" in #infra: https:.*\nThe question is not open: .*disk full/);
});

test("a page goes to the inbox of the owner in the channel of the project", async () => {
  const { client, watches, publish } = setup();
  const { text, details } = await publish({ text: "# Load test\n\nAll good." });
  assert.equal(text, `Published "Load test" in #infra: https://hub.example/a/${details.artifact.id}`);
  const sent = upload(client);
  assert.deepEqual([sent.kind, sent.createThread, sent.initialPhase], ["markdown", true, "inbox"]);
  assert.deepEqual(actions(client), []);
  assert.deepEqual(watches, [{ target: { kind: "artifact", artifact_id: details.artifact.id }, since: 40, once: false }]);
});

test("to: another channel, a thread, a session, or only a link", async () => {
  const { client, publish } = setup();
  const page = { title: "Report", text: "x" };
  assert.match((await publish({ ...page, to: "#postbox" })).text, / in #postbox: /);
  const thread = client.addThread({ title: "Topic" });
  assert.match((await publish({ ...page, to: "topic" })).text, /^Published "Report" on "Topic": /);
  assert.equal(upload(client).threadId, thread.id);
  const link = await publish({ ...page, to: "none" });
  assert.equal(link.details.artifact.thread_id, null);
  const sent = await publish({ ...page, to: "dev-2" });
  assert.match(sent.text, /^Published "Report" and sent the link to dev-2 \(mira/);
  assert.deepEqual(client.calls.at(-1), ["send", { to: "pi-infra-0002@op", text: `Report: https://hub.example/a/${sent.details.artifact.id}` }]);
  const note = "No session has the name `bob@mac`. The message waits in case one takes it.";
  client.send = async () => ({ status: "queued", message_id: "m1", note });
  assert.match((await publish({ ...page, to: "bob@mac" })).text, /^Published "Report": \S+\nNo session has the name `bob@mac`\./);
});

test("an update keeps the link and the title, and one watch", async () => {
  const { client, watches, publish } = setup();
  const { details } = await publish({ title: "Report", text: "one" });
  const { text } = await publish({ text: "two", update: `https://hub.example/a/${details.artifact.id}` });
  assert.equal(text, `Updated "two": https://hub.example/a/${details.artifact.id}`.replace('"two"', '"Report"'));
  assert.deepEqual([upload(client).artifactId, upload(client).createThread], [details.artifact.id, undefined]);
  assert.equal(watches.length, 1);
  await assert.rejects(publish({ text: "x", update: "Report" }), /"update" must be the ID or the link of a page/);
});

test("a changed form asks again", async () => {
  const { client, publish } = setup();
  const { details } = await publish(question);
  const [thread] = client.threads.values();
  thread.record = { state: { phase: "waiting_agent" }, approval: { pending: false } }; // The owner answered.
  await publish({ ...question, title: undefined, text: "Three ways.", update: details.artifact.id });
  assert.equal(thread.record.approval.pending, true);
  await assert.rejects(publish({ text: "x", update: details.artifact.id }), /This page is a form\. Give all its "fields" again\./);
});

test("files keep their own title, and a diff file is a diff", async () => {
  const { client, publish } = setup();
  assert.match((await publish({ paths: ["report.html"], to: "none" })).text, /^Published "report": .*\nwarning: style\.css is missing$/);
  assert.equal(upload(client).kind, undefined);
  await publish({ paths: ["fix.patch"], to: "none" });
  assert.equal(upload(client).kind, "diff");
});

test("a run without an inbox says that no answer comes", async () => {
  const { watches, publish } = setup({ listening: () => false });
  assert.match((await publish(question)).text, /This run cannot receive answers\. Read them later with postbox_read\.$/);
  assert.deepEqual(watches, []);
});

test("the kind of a text", () => {
  for (const text of ["<!doctype html><p>x", "\n<!-- a -->\n<html lang=en>", "<style>a{}</style><main>x</main>"]) assert.equal(textKind(text), "html", text);
  for (const text of ["diff --git a/x b/x\n", "--- a/x\n+++ b/x\n@@"]) assert.equal(textKind(text), "diff", text);
  for (const text of ["# Title\n<div>x</div>", "<details>x</details>", "--- \ntitle: x\n---", "a <b>b</b>"]) assert.equal(textKind(text), "markdown", text);
});
