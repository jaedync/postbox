import test from "node:test";
import assert from "node:assert/strict";

import { createMailbox, titleOf } from "../src/mailbox.mjs";
import { nextWork } from "../src/obligations.mjs";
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
  assert.equal(await say("otto"), "Sent to dev-6 (otto, offline, old, op). It reads the message when it starts again. An answer comes to you as a message.");
  assert.equal(await say("mira@op", "Build is green."), "Sent to dev-2 (mira, online, infra, op). An answer comes to you as a message.");
  assert.deepEqual(client.calls.at(-1), ["send", { to: "pi-infra-0002@op", text: "Build is green." }]);
  assert.deepEqual(client.names(), ["listPeers", "send", "listPeers", "send"]);
});

test("a wrong name sends nothing and gives the names that are near it", async () => {
  const { client, say } = setup();
  await assert.rejects(say("miro"), (err) => {
    assert.equal(err.code, "unknown_name");
    assert.match(err.message, /^No agent, channel or thread has the name "miro"\. Near it: dev-2 \(mira, online, infra, op\); dev-5 \(mira, /);
    return true;
  });
  await assert.rejects(say("zzqqxx"), /Nothing has a name near it\. Sessions: dev-2 \(mira, .*\. Channels: #general #infra #postbox\./);
  await assert.rejects(say("#infre"), /Postbox has no channel "#infre"\. Near it: #infra\./);
  await assert.rejects(say("mira"), /2 sessions have the name "mira"\. Use the first word of one: dev-2 \(mira, .*; dev-5 \(mira, /);
  await assert.rejects(say("scou", "x", ["scout"]), /has the name/);
  await assert.rejects(createMailbox(client).send({ to: "scou", text: "x" }, { extra: ["scout"] }), /Near it: scout\./);
  assert.ok(!client.names().includes("send"));
});

test("a list with one wrong name sends nothing", async () => {
  const { client, say } = setup();
  await assert.rejects(say(["mira@op", "nobodyxyz"]), /nobodyxyz/);
  assert.ok(!client.names().includes("send"));
  assert.match(await say(["dev-2", "mira@op", "dev-3"]), /^Sent to dev-2 .*\nSent to dev-3 /, "two names of one session send one message");
});

test("a list whose second message fails says who has the first one", async () => {
  const { client, say } = setup();
  const send = client.send;
  client.send = async (args) => {
    if (args.to === "pi-infra-0002@op") return send.call(client, args);
    throw new Error("the hub is gone");
  };
  await assert.rejects(say(["dev-2", "dev-3"]), (err) => /^Sent to dev-2 .*\nThe rest was not sent: the hub is gone$/.test(err.message));
  await assert.rejects(say(["dev-3", "dev-2"]), /^Error: the hub is gone$/);
});

test("the owner and this session are no targets", async () => {
  const { say } = setup();
  for (const name of ["owner", "the user", "@human"]) await assert.rejects(say(name), /ask with publish\(\{ title, fields \}\)/, name);
  await assert.rejects(say("dev-1"), /"dev-1" is this session/);
});

test("a message to an agent that waits answers its ask, one time", async () => {
  const { client, box, say } = setup();
  const ask = uuid(90);
  client.asks.set(ask, {});
  box.note({ kind: "peer_message", ask_id: ask, from: "pi-infra-0002@op", from_handle: "dev-2", text: "Which port?" });
  assert.equal(await say("mira@op", "8080"), "Answered dev-2 (mira, online, infra, op).");
  assert.deepEqual(client.calls.at(-1), ["reply", { askId: ask, text: "8080" }]);
  assert.match(await say("dev-2", "And use TLS."), /^Sent to dev-2/);
});

test("an answer that comes too late goes as a message", async () => {
  const { client, box, say } = setup();
  box.note({ kind: "peer_message", ask_id: uuid(91), from: "pi-infra-0002@op", from_handle: "dev-2", text: "Which port?" });
  assert.match(await say("dev-2", "8080"), /^Sent to dev-2/);
  assert.deepEqual(client.names().filter((name) => name !== "listPeers"), ["reply", "send"]);
  box.note({ kind: "peer_message", ask_id: uuid(92), from: "pi-infra-0002@op", from_handle: "dev-2", text: "?" });
  assert.match(await say(uuid(92), "8080"), /^Sent to dev-2/, "the ID of the ask works too");
  client.asks.set(uuid(93), {});
  box.note({ kind: "peer_message", ask_id: uuid(93), from: "cron-job@op", text: "?" });
  assert.equal(await say("cron-job", "yes"), "Answered cron-job@op.", "an agent that asks and is in no list");
});

test("a channel gets a new thread with a title from the text, and its answers come back", async () => {
  const { client, watches, say } = setup();
  const told = await say("#infra", "## The **staging** certificate ends on Friday\n\nWho renews it?");
  const [thread] = client.threads.values();
  assert.equal(thread.title, "The staging certificate ends on Friday");
  assert.match(thread.slug, /^the-staging-certificate-ends-on-friday-[0-9a-f]{6}$/);
  assert.equal(client.placements[thread.id], "infra");
  assert.equal(told, `Started the thread "The staging certificate ends on Friday" in #infra: https://hub.example/#/thread/${thread.id} An answer comes to you as a message.`);
  assert.deepEqual(watches, [{ target: { kind: "thread", thread_id: thread.id }, once: false }]);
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
    assert.match(await say(to), /^Posted on "(Release 1\.4|Plan)"\./, to);
  }
  assert.equal(thread.messages.length, 5);
  await assert.rejects(say(uuid(999)), /no thread and no page with the ID/);
  const loose = await client.publishArtifact({ title: "Loose", kind: "markdown" });
  await assert.rejects(say(loose.artifact.id), /This page has no thread/);
});

test("the next post on a thread wakes the agent whose post came to this session, one time", async () => {
  const { client, box, say } = setup();
  const thread = client.addThread({ record: { state: { phase: "inbox" } } });
  const reply = { kind: "thread_reply", thread_id: thread.id, via: "agent", actor: "agent::pi-infra-0002@op", actor_handle: "dev-2", body: "?" };
  box.note(reply);
  box.note({ ...reply, via: "human", actor: "owner", actor_handle: "owner" });
  assert.match(await say(thread.id, "2/5 Run the tests"), /^Posted on "T"\.$/);
  assert.match(await say(thread.id, "Done."), /Woke pi-infra-0002\./);
  await say(thread.id, "One more note.");
  assert.deepEqual(posts(client).map(({ kind, wake }) => [kind, wake]), [["progress", undefined], ["message", ["dev-2"]], ["message", undefined]]);
});

test("the first post on a thread that was handed over takes it", async () => {
  const { client, box, say } = setup();
  const thread = client.addThread({});
  box.note({ kind: "thread_state_changed", thread_id: thread.id, actor: "agent::pi-infra-0002@op", actor_handle: "dev-2" });
  assert.match(await say(thread.id, "I take it."), /Woke pi-infra-0002\. You have this thread now: do its work\.$/);
  assert.equal(thread.record.state.phase, "working");
  await say(thread.id, "Done.");
  assert.deepEqual(client.calls.filter(([name]) => name === "sendCommand").map(([, , action]) => action), ["claim", "renew"]);
});

test("only one of several agents gets the thread, and the others learn who has it", async () => {
  const { client, box, say } = setup();
  const thread = client.addThread({ owner_handle: "dev-3", record: { state: { phase: "working", owner: "pi-dev-0003@op" }, approval: {} } });
  box.note({ kind: "thread_reply", thread_id: thread.id, via: "human", notified: ["pi-dev-0001@op", "pi-dev-0003@op"] });
  assert.match(await say(thread.id, "I take it."), /dev-3 has this thread and does its work\.$/);
  await say(thread.id, "Fine.");
  assert.equal(client.calls.filter(([name]) => name === "sendCommand").length, 1, "a refused claim is not repeated");
});

test("a run without an inbox says that no answer comes", async () => {
  const { watches, say } = setup({ listening: () => false });
  assert.match(await say("dev-2"), /This run cannot receive an answer\.$/);
  await say("#infra");
  assert.deepEqual(watches, []);
});

test("restore keeps only what the session has not read", async () => {
  const { client, box, say } = setup();
  const thread = client.addThread({ record: { state: { phase: "inbox" } } });
  const event = (handle) => ({ kind: "thread_reply", thread_id: thread.id, via: "agent", actor_handle: handle });
  box.note(event("dev-2"));
  box.restore([event("dev-3")]);
  await say(thread.id);
  assert.deepEqual(posts(client)[0].wake, ["dev-3"]);
});

test("titles: the first line, without marks, cut between words", () => {
  assert.equal(titleOf("\n\n- **Fix** `x`\nmore"), "Fix x");
  const long = titleOf("word ".repeat(60));
  assert.ok(long.length <= 100 && long.endsWith("word…"), long);
});

test("the work on a thread moves only through its states", () => {
  assert.equal(nextWork(undefined, "taken"), undefined);
  assert.equal(nextWork("Offered", "taken"), "Mine");
  assert.equal(nextWork("Mine", "refused"), "Theirs");
  assert.equal(nextWork("Theirs", "offer"), "Offered");
});
