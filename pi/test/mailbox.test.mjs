import test from "node:test";
import assert from "node:assert/strict";

import { createMailbox, titleOf } from "../src/mailbox.mjs";
import { PostboxHttpError, PostboxRpcError } from "../src/client.mjs";
import { memoryClient, uuid } from "./helpers/memory_client.mjs";

function setup(options = {}) {
  const client = memoryClient(options.hub);
  const watches = [];
  const box = createMailbox(client, { subscribeReply: (watch) => watches.push(watch), ...options });
  return { client, watches, box, say: async (to, text = "Hello.", context) => (await box.send({ to, text }, context)).text };
}
const posts = (client) => client.calls.filter(([name]) => name === "postMessage").map(([, id, body]) => ({ id, kind: body.kind, wake: body.wake }));

test("a session gets a message by its plain name, with one call to the hub before it", async () => {
  const { client, say } = setup();
  assert.equal(await say("otto"), "Sent to dev-6 (otto, offline, old, op). The message waits for it. An answer comes to you as a message.");
  assert.equal(await say("mira@op", "Build is green."), "Sent to dev-2 (mira, online, infra, op). An answer comes to you as a message.");
  assert.deepEqual(client.calls.at(-1), ["send", { to: "pi-infra-0002@op", text: "Build is green." }]);
  assert.deepEqual(client.names(), ["listPeers", "send", "listPeers", "send"]);
});

test("a wrong name sends nothing and gives the names that are near it", async () => {
  const { client, say } = setup();
  await assert.rejects(say("miro"), (err) => {
    assert.equal(err.code, "unknown_name");
    assert.match(err.message, /^No session, channel or thread has the name "miro"\. Names near it: dev-2 \(mira, online, infra, op\); dev-5 \(mira, /);
    return true;
  });
  await assert.rejects(say("zzqqxx"), /Nothing has a name near it\. Sessions: dev-2 \(mira, .*\. Channels: #general #infra #postbox\./);
  await assert.rejects(say("pi-infra-0009"), /Names near it: dev-2 \(mira, online, infra, op\), address pi-infra-0002@op/, "a name in the address, which the line does not show");
  await assert.rejects(say("#infre"), /Postbox has no channel "#infre"\. Names near it: #infra\./);
  await assert.rejects(say("mira"), /2 sessions have the name "mira"\. Use the first word of one: dev-2 \(mira, .*; dev-5 \(mira, /);
  await assert.rejects(say("scou", "x", { extra: ["scout"] }), /Names near it: scout\./);
  assert.ok(!client.names().includes("send"));
});

test("a list with one wrong name sends nothing", async () => {
  const { client, say } = setup();
  await assert.rejects(say(["mira@op", "nobodyxyz"]), /nobodyxyz/);
  assert.ok(!client.names().includes("send"));
  assert.match(await say(["dev-2", "mira@op", "dev-3"]), /^Sent to dev-2 .*\nSent to dev-3 /, "two names of one session send one message");
});

test("a list tries each session, and the error says who has the message", async () => {
  const { client, say } = setup();
  const send = client.send;
  client.send = async (args) => (args.to === "pi-dev-0003@op" ? Promise.reject(new PostboxHttpError(429, "too many messages")) : send.call(client, args));
  await assert.rejects(say(["dev-3", "dev-2", "dev-4"]), (err) => {
    assert.match(err.message, /^Sent to dev-2 .*\nSent to dev-4 .*\nNot sent to dev-3 \(dev, online, op\): .*too many messages/);
    return err.code === "not_sent_to_all";
  });
});

test("a failure says if the message can be there", async () => {
  const { client, say } = setup();
  const fails = (err) => { client.send = async () => { throw err; }; };
  for (const err of [new TypeError("fetch failed"), new PostboxHttpError(502, "bad gateway"), new PostboxRpcError("client_timeout", "no answer in 30 s")]) {
    fails(err);
    await assert.rejects(say("dev-2"), /^Error: No receipt for the message to dev-2 .*, so it can be there already: /, err.message);
  }
  for (const err of [new PostboxHttpError(429, "too many messages"), new PostboxRpcError("rate_limited", "too many messages")]) {
    fails(err);
    await assert.rejects(say("dev-2"), /^Error: Not sent to dev-2 /, err.message);
  }
});

test("an address that is not on the list goes to the hub, and the text gives the hub's note", async () => {
  const { client, say } = setup();
  assert.equal(await say("bob@mac"), "Sent to bob@mac (not on the list, mac). The message waits for it. An answer comes to you as a message.");
  const note = "No session is registered with this name now. The message waits until one reads it under this name. Names near it: pi-infra-0002@op.";
  client.send = async () => ({ status: "queued", message_id: "m1", note });
  assert.equal(await say(["pi-infra-0003@op", "bob@mac"]), `pi-infra-0003@op: ${note}\nbob@mac: ${note}`);
});

test("the owner and this session are no targets", async () => {
  const { say } = setup();
  for (const name of ["owner", "the user", "@human"]) await assert.rejects(say(name), /ask with publish\(\{ title, fields \}\)/, name);
  await assert.rejects(say("dev-1"), /"dev-1" is this session/);
});

test("ask: answers that question, and no other name can take the answer", async () => {
  const { client, say } = setup();
  const ask = uuid(90);
  client.asks.set(ask, {});
  assert.equal(await say(`ask:${ask}`, "8080", { extra: ["dev-2", `ask:${ask}`] }), "The agent that asked has your answer.");
  assert.deepEqual(client.calls, [["reply", { askId: ask, text: "8080" }]], "one call, and no search for a name");
  await assert.rejects(say(`ask:${ask}`, "8081"), /^Error: Not sent: this question is closed\. It has an answer, or its time is over\./);
  await assert.rejects(say([`ask:${ask}`, "dev-2"]), /An answer goes to one question/);
  assert.match(await say("dev-2", "And use TLS."), /^Sent to dev-2/, "a name is always a message");
  assert.equal(client.names().filter((name) => name === "send").length, 1);
});

test("a channel gets a new thread with a title from the text, and its answers come back", async () => {
  const { client, watches, say } = setup();
  const told = await say("#infra", "## The **staging** certificate ends on Friday\n\nWho renews it?");
  const [thread] = client.threads.values();
  assert.equal(thread.title, "The staging certificate ends on Friday");
  assert.match(thread.slug, /^the-staging-certificate-ends-on-friday-[0-9a-f]{6}$/);
  assert.equal(client.placements[thread.id], "infra");
  assert.equal(told, `Started the thread "The staging certificate ends on Friday" in #infra: https://hub.example/#/thread/${thread.id} An answer comes to you as a message.`);
  assert.deepEqual(watches, [{ target: { kind: "thread", thread_id: thread.id, posts_only: true }, once: false }]);
  assert.match(await say("infra"), /in #infra/, "a channel needs no mark when no session has its name");
  assert.match(await say("#general"), /in #general/);
});

test("a list posts on the channel and wakes the named sessions", async () => {
  const { client, say } = setup();
  assert.match(await say(["#infra", "mira@op"], "Please look."), /Woke pi-infra-0002\./);
  assert.deepEqual(posts(client)[0].wake, ["pi-infra-0002@op"]);
  await assert.rejects(say(["#infra", "#postbox"]), /one thread or channel/);
});

test("a thread is found by ID, link, title or a page on it", async () => {
  const { client, say } = setup();
  const thread = client.addThread({ title: "Release 1.4", slug: "release-1-4", record: { state: { phase: "inbox" } } });
  const { artifact } = await client.publishArtifact({ title: "Plan", kind: "markdown", threadId: thread.id });
  for (const to of [thread.id, `https://hub.example/#/thread/${thread.id}`, "release 1.4", "release-1-4", `https://hub.example/a/${artifact.id}`]) {
    assert.match(await say(to), /^Posted on "(Release 1\.4|Plan)"\.$/, to);
  }
  assert.equal(thread.messages.length, 5);
  await assert.rejects(say(uuid(999)), /no thread and no page with the ID/);
  const loose = await client.publishArtifact({ title: "Loose", kind: "markdown" });
  await assert.rejects(say(loose.artifact.id), /This page has no thread/);
});

test("a post wakes the sessions that it names, and a step wakes nobody else", async () => {
  const { client, say } = setup();
  const thread = client.addThread({ record: { state: { phase: "inbox" } } });
  assert.equal(await say(thread.id, "2/5 Run the tests"), 'Posted on "T".');
  assert.match(await say([thread.id, "pi-infra-0002@op"], "Done."), /Woke pi-infra-0002\./);
  assert.deepEqual(posts(client).map(({ kind, wake }) => [kind, wake]), [["progress", undefined], ["message", ["pi-infra-0002@op"]]]);
});

const handover = (agent) => ({ state: { phase: "waiting_agent", target: agent ? { agent } : "any" }, approval: {} });
const claims = (client) => client.calls.filter(([name]) => name === "sendCommand").map(([, , action]) => action);

test("the first post on a thread that was handed over takes it", async () => {
  const { client, say } = setup();
  const thread = client.addThread({ record: handover("pi-dev-0001@op") });
  assert.equal(await say(thread.id, "I take it."), 'Posted on "T". You have this thread now: do its work.');
  assert.equal(thread.record.state.phase, "working");
  assert.equal(await say(thread.id, "Done."), 'Posted on "T".');
  const open = client.addThread({ record: handover(null) });
  assert.equal(await say(open.id, "A note."), 'Posted on "T".', "a thread for any agent stays free");
  assert.deepEqual(claims(client), ["claim"]);
});

test("a post on the handoff of another agent does not take it", async () => {
  const { client, say } = setup();
  const thread = client.addThread({ record: handover("pi-dev-0003@op") });
  client.sendCommand = async () => { throw new PostboxHttpError(409, "not the target"); };
  assert.equal(await say(thread.id, "A note."), 'Posted on "T".');
});

test("take: gives the thread to one of several agents, and the others learn who has it", async () => {
  const { client, say } = setup();
  const free = client.addThread({ record: handover(null) });
  assert.equal(await say(`take:${free.id}`, "I take it."), 'Posted on "T". You have this thread now: do its work.');
  assert.equal(await say(`take:${free.id}`, "Still mine."), 'Posted on "T". You have this thread already.');
  const busy = client.addThread({ owner_handle: "dev-3", record: { state: { phase: "working", owner: "pi-dev-0003@op" }, approval: {} } });
  await assert.rejects(say(`take:${busy.id}`, "I take it."), /^Error: Not posted: dev-3 has this thread and does its work\.$/);
  const inbox = client.addThread({ record: { state: { phase: "inbox" }, approval: {} } });
  await assert.rejects(say(`take:${inbox.id}`, "I take it."), /^Error: Not posted: no agent can take this thread now\.$/);
  assert.deepEqual([busy.messages, inbox.messages], [[], []]);
  await assert.rejects(say("take:dev-2"), /"take:" goes with a thread/);
});

test("a run without an inbox says that no answer comes", async () => {
  const { client, watches, say } = setup({ listening: () => false });
  assert.match(await say("dev-2"), /This run cannot receive an answer\.$/);
  await say("#infra");
  assert.deepEqual(watches, []);
  client.send = async () => { throw new PostboxHttpError(403, "the sender is not registered"); };
  await assert.rejects(say("dev-2"), /^Error: Not sent: this run has no address on Postbox, .* message\(\{ to: \["#channel", "mira"\], text \}\)$/);
});

test("titles: the first line, without marks, cut between words", () => {
  assert.equal(titleOf("\n\n- **Fix** `x`\nmore"), "Fix x");
  const long = titleOf("word ".repeat(60));
  assert.ok(long.length <= 100 && long.endsWith("word…"), long);
});
