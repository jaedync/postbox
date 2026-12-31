import test from "node:test";
import assert from "node:assert/strict";

import { PostboxHttpError } from "../src/client.mjs";
import { PublishError } from "../src/publish_files.mjs";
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
  assert.deepEqual(watches, [{ target: { kind: "artifact", artifact_id: details.artifact.id, artifact_rev: 1, thread_id: thread.id }, since: 40, once: false }]);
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

test("a form goes on the named thread, or nothing is published when that thread takes no question", async () => {
  const { client, publish } = setup();
  const free = client.addThread({ title: "Free" });
  assert.match((await publish({ ...question, to: free.id })).text, /^Asked the owner: "Release" on "Free": /);
  assert.equal(free.record.approval.pending, true);
  const inbox = { state: { phase: "inbox" }, approval: {} };
  const asked = { state: { phase: "inbox" }, approval: { pending: true } };
  const busy = { state: { phase: "working", owner: "pi-dev-0003@op" }, approval: {} };
  for (const record of [inbox, asked, busy]) {
    const named = client.addThread({ title: "Named", record });
    const before = client.artifacts.size;
    await assert.rejects(publish({ ...question, to: named.id }), /^NameError: Nothing was published: "Named" takes no question now\. Leave "to" out, and the form gets its own thread\.$/);
    assert.deepEqual([client.artifacts.size, named.record], [before, record]);
  }
});

test("a place that publish cannot use is an error before the upload, and the error says what works", async () => {
  const { client, publish } = setup();
  const page = { title: "Report", text: "x" };
  const { details: { artifact: alone } } = await publish({ ...page, to: "none" });
  const calls = client.calls.length;
  for (const [input, error] of [
    [{ ...page, update: alone.id, to: "#postbox" }, /a new revision stays where its page is\. Leave "to" out, or leave "update" out/],
    [{ ...page, update: alone.id, to: "dev-2" }, /a new revision stays where its page is/],
    [{ ...question, to: "none" }, /a form needs a thread, where the owner sees its question\. Leave "to" out, or give a "#channel"/],
    [{ ...page, to: "me" }, /"me" is this session\. Leave "to" out .*, or use "none" for only a link/],
    [{ ...page, to: alone.id }, /that page has no thread/],
    [{ ...page, to: `https://hub.example/?artifact=${alone.id}#/thread/${alone.id}` }, /is not a link to one thread or one page/],
    [{ ...page, to: "mira" }, /2 sessions have the name/],
  ]) await assert.rejects(publish(input), (err) => err.code === "unknown_name" && error.test(err.message), JSON.stringify(input.to));
  assert.ok(!client.calls.slice(calls).some(([name]) => /^publish|Thread$|send/.test(name) && name !== "getThread"), "nothing left");
});

test("a channel that refuses gets no page, and neither does #general", async () => {
  const { client, publish } = setup();
  client.startThreadIn = async () => { throw new PostboxHttpError(409, "channel is archived"); };
  for (const input of [question, { title: "Report", text: "x" }]) await assert.rejects(publish({ ...input, to: "#postbox" }), /The thread "Re\w+" was not sent: .*channel is archived/);
  assert.deepEqual([client.threads.size, client.artifacts.size], [0, 0]);
});

test("a revision that another one replaced does not ask, and says so", async () => {
  const { client, publish } = setup();
  const { details } = await publish(question);
  const upload = client.publishArtifact;
  const [thread] = client.threads.values();
  thread.record = { state: { phase: "waiting_agent" }, approval: { pending: false } }; // The owner answered.
  client.publishArtifact = async (input) => {
    const mine = await upload.call(client, input);
    await upload.call(client, input); // Another session was faster than this receipt.
    return mine;
  };
  const late = await publish({ ...question, update: details.artifact.id });
  assert.match(late.text, /^Updated "Release": \S+\nRevision 3 took the place of this one, revision 2\./);
  assert.doesNotMatch(late.text, /The answers come to you/);
  assert.deepEqual([late.details.asks, late.details.warning, thread.record.approval.pending], [false, "replaced by revision 3", false]);
});

test("a channel of the project that refuses is in the details and in the row", async () => {
  const { client, publish } = setup();
  const http = client.httpJson;
  client.httpJson = async (method, ...rest) => (method === "PUT" ? Promise.reject(new PostboxHttpError(409, "archived")) : http.call(client, method, ...rest));
  const { text, details } = await publish({ title: "Report", text: "x" });
  assert.match(text, /\nThe hub did not take the channel \(409\), so the thread is in general\./);
  assert.deepEqual([details.warning, /did not take/.test(details.placement)], ["in #general", true]);
  const none = await setup({ channelOf: async () => "shop" }).publish({ title: "Report", text: "x" });
  assert.deepEqual([none.details.warning, /has no channel #shop/.test(none.details.placement)], [undefined, true], "a project without a channel is no problem");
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
  assert.equal(sent.text, `Published "Report": https://hub.example/a/${sent.details.artifact.id}\nThe message to pi-infra-0002@op (dev-2, mira, online, infra) has no receipt, so it can be there already: fetch failed.`);
  const command = client.sendCommand;
  client.sendCommand = async () => { throw new PostboxHttpError(500, "disk full"); };
  const form = await publish(question);
  assert.match(form.text, /^Published "Release" in #infra: https:.*\nThe owner possibly sees no open question: .*disk full/);
  assert.deepEqual([form.details.asks, form.details.warning], [false, "no open question"]);
  client.sendCommand = async (id, call) => { await command.call(client, id, call); if (call.action === "ask_human") throw new TypeError("fetch failed"); };
  const open = await publish(question);
  assert.match(open.text, /^Asked the owner: "Release"/, "the hub has the question, and only its receipt is lost");
  assert.equal(open.details.asks, true);
});

test("the link stays in the result when the watch fails, and the text promises no answer", async () => {
  const { publish } = setup({ subscribeReply: () => { throw new Error("the disk is full"); } });
  const { text, details } = await publish(question);
  assert.equal(text, `Asked the owner: "Release" in #infra: https://hub.example/a/${details.artifact.id}\nNo answer comes to you by itself (the disk is full). Read the answers later with postbox_read.`);
  assert.equal(details.warning, "no answer comes by itself");
});

test("an upload without a receipt can be on the hub, and one with a refusal is not", async () => {
  const { client, publish } = setup();
  client.publishArtifact = async () => { throw new TypeError("fetch failed"); };
  await assert.rejects(publish({ title: "Report", text: "x" }), /^Error: The page "Report" has no receipt, so it can be there already: fetch failed\. Look for it with postbox_read\(\{ search: "Report" \}\) before you publish it again\.$/);
  client.publishPaths = async () => { throw new PublishError("cannot read a.html: ENOENT"); };
  await assert.rejects(publish({ paths: ["a.html"] }), /^Error: The page "a\.html" was not sent: cannot read/);
});

test("a page goes to the inbox of the owner in the channel of the project", async () => {
  const { client, watches, publish } = setup();
  const { text, details } = await publish({ text: "# Load test\n\nAll good." });
  assert.equal(text, `Published "Load test" in #infra: https://hub.example/a/${details.artifact.id}`);
  const sent = upload(client);
  assert.deepEqual([sent.kind, sent.createThread, sent.initialPhase], ["markdown", true, "inbox"]);
  assert.deepEqual(actions(client), []);
  assert.deepEqual(watches, [{ target: { kind: "artifact", artifact_id: details.artifact.id, artifact_rev: 1 }, since: 40, once: false }]);
});

test("to: another channel, a thread, a session, or only a link", async () => {
  const { client, publish } = setup();
  const page = { title: "Report", text: "x" };
  assert.match((await publish({ ...page, to: "#postbox" })).text, / in #postbox: /);
  const thread = client.addThread({ title: "Topic" });
  assert.match((await publish({ ...page, to: thread.id })).text, /^Published "Report" on "Topic": /);
  assert.equal(upload(client).threadId, thread.id);
  const link = await publish({ ...page, to: "none" });
  assert.equal(link.details.artifact.thread_id, null);
  const sent = await publish({ ...page, to: "dev-2" });
  assert.match(sent.text, /^Published "Report" and sent the link to pi-infra-0002@op \(dev-2/);
  assert.deepEqual(client.calls.at(-1), ["send", { to: "pi-infra-0002@op", text: `Report: https://hub.example/a/${sent.details.artifact.id}` }]);
  const note = "No session is registered with this name now.";
  client.send = async () => ({ status: "queued", message_id: "m1", note });
  const waits = await publish({ ...page, to: "bob@mac" });
  assert.match(waits.text, /^Published "Report": \S+\nbob@mac: No session is registered/);
  assert.equal(waits.details.warning, "the link waits for bob@mac");
  client.send = async () => { throw new Error("fetch failed"); };
  const lost = await publish({ ...page, to: "bob@mac" });
  assert.match(lost.text, /^Published "Report": \S+\nThe message to bob@mac has no receipt, so it can be there already: fetch failed\.$/);
  assert.equal(lost.details.warning, "the link to bob@mac is not confirmed");
  client.send = async () => { throw Object.assign(new Error("too many messages"), { status: 429 }); };
  assert.equal((await publish({ ...page, to: "bob@mac" })).details.warning, "the link to bob@mac is not confirmed");
  assert.match((await publish({ ...page, to: "the owner" })).text, /^Published "Report" in #infra: /, "the owner reads the channel of the project");
  const before = client.artifacts.size;
  for (const to of ["ask:7", `take:${thread.id}`, "topic"]) await assert.rejects(publish({ ...page, to }), { code: "unknown_name" }, to);
  assert.equal(client.artifacts.size, before, "a wrong place publishes nothing");
});

test("an update keeps the link and the title, and watches the new revision", async () => {
  const { client, watches, publish } = setup();
  const { details } = await publish({ title: "Report", text: "one" });
  const { text } = await publish({ text: "two", update: `https://hub.example/a/${details.artifact.id}` });
  assert.equal(text, `Updated "two": https://hub.example/a/${details.artifact.id}`.replace('"two"', '"Report"'));
  assert.deepEqual([upload(client).artifactId, upload(client).createThread], [details.artifact.id, undefined]);
  assert.deepEqual(watches.map(({ target }) => target.artifact_rev), [1, 2]);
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
