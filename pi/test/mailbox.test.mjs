import test from "node:test";
import assert from "node:assert/strict";

import { createMailbox, titleOf } from "../src/mailbox.mjs";
import { PostboxHttpError, PostboxRpcError } from "../src/client.mjs";
import { memoryClient, PEERS, uuid } from "./helpers/memory_client.mjs";

function setup(options = {}) {
  const client = memoryClient(options.hub);
  const watches = [];
  const box = createMailbox(client, { subscribeReply: (watch) => watches.push(watch), directory: { peers: () => options.hub?.peers ?? PEERS }, ...options });
  return { client, watches, box, say: async (to, text = "Hello.", context) => (await box.send({ to, text }, context)).text };
}
const posts = (client) => client.calls.filter(([name]) => name === "postMessage").map(([, id, body]) => ({ id, kind: body.kind, wake: body.wake }));

test("a session gets a message by its plain name, with one call to the hub before it", async () => {
  const { client, say } = setup();
  assert.equal(await say("otto"), "Sent to pi-old-0006@op (dev-6, otto, offline, old). The message waits for it. An answer comes to you as a message.");
  assert.equal(await say("pi-infra-0002", "Build is green."), "Sent to pi-infra-0002@op (dev-2, mira, online, infra). An answer comes to you as a message.");
  assert.deepEqual(client.calls.at(-1), ["send", { to: "pi-infra-0002@op", text: "Build is green." }]);
  assert.deepEqual(client.names(), ["listPeers", "send", "listPeers", "send"]);
});

test("a wrong name sends nothing and gives the names that are near it", async () => {
  const { client, say } = setup();
  const thread = client.addThread({ title: "Release 1.4" });
  await assert.rejects(say("miro"), (err) => {
    assert.equal(err.code, "unknown_name");
    assert.match(err.message, /^No session has the name "miro"\. Names near it: pi-infra-0002@op \(dev-2, mira, online, infra\); pi-site-0005@someones-macbook-pro\.local \(dev-5, mira, /);
    return true;
  });
  await assert.rejects(say("zzqqxx"), /Nothing has a name near it\. Sessions: pi-infra-0002@op \(dev-2, mira, .*\. Channels: #general #infra #postbox\./);
  await assert.rejects(say("pi-infra-0009"), /Names near it: pi-infra-0002@op \(dev-2, mira, online, infra\)/);
  await assert.rejects(say("infra"), /No session has the name "infra"\. Names near it: #infra; /, "a channel needs its mark");
  await assert.rejects(say("release 1.4"), new RegExp(`Names near it: ${thread.id} \\(the thread "Release 1\\.4"\\)`), "a title is no destination");
  await assert.rejects(say("DEV-2"), /Names near it: pi-infra-0002@op \(dev-2, /);
  await assert.rejects(say("#infre"), /Postbox has no channel "#infre"\. Names near it: #infra\./);
  await assert.rejects(say("mira"), /2 sessions have the name "mira"\. Use the address of one: pi-infra-0002@op \(dev-2, .*; pi-site-0005@\S+ \(dev-5, /);
  await assert.rejects(say("scou", "x", { extra: ["scout"] }), /Names near it: scout\./);
  assert.ok(!client.names().includes("send"));
});

test("a list with one wrong name sends nothing", async () => {
  const { client, say } = setup();
  await assert.rejects(say(["dev-2", "nobodyxyz"]), /nobodyxyz/);
  assert.ok(!client.names().includes("send"));
  assert.match(await say(["dev-2", "pi-infra-0002@op", "dev-3"]), /^Sent to pi-infra-0002@op\..*\nSent to pi-dev-0003@op /, "two names of one session send one message");
});

test("a list tries each session, and the error says who has the message", async () => {
  const { client, say } = setup();
  const send = client.send;
  client.send = async (args) => (args.to === "pi-dev-0003@op" ? Promise.reject(new PostboxHttpError(429, "too many messages")) : send.call(client, args));
  await assert.rejects(say(["dev-3", "dev-2", "dev-4"]), (err) => {
    assert.match(err.message, /^Sent to pi-infra-0002@op .*\nSent to pi-dev-0004@op .*\nThe message to pi-dev-0003@op \(dev-3, dev, online\) was not sent: .*too many messages/);
    return err.code === "not_sent_to_all";
  });
});

test("a failure says if the message can be there", async () => {
  const { client, say } = setup();
  const fails = (err) => { client.send = async () => { throw err; }; };
  for (const err of [new TypeError("fetch failed"), new PostboxHttpError(502, "bad gateway"), new PostboxRpcError("client_timeout", "no answer in 30 s")]) {
    fails(err);
    await assert.rejects(say("dev-2"), /^Error: The message to pi-infra-0002@op .* has no receipt, so it can be there already: /, err.message);
  }
  const noHub = Object.assign(new Error("connect ECONNREFUSED"), { code: "ECONNREFUSED" });
  for (const err of [new PostboxHttpError(429, "too many messages"), new PostboxRpcError("rate_limited", "too many messages"), noHub]) {
    fails(err);
    await assert.rejects(say("dev-2"), /^Error: The message to pi-infra-0002@op .* was not sent: /, err.message);
  }
});

test("a name that fits two sessions reaches none of them, also when it is the handle of one", async () => {
  const twins = [...PEERS, { address: "dev-2@desk", handle: "dev-9", label: "x", status: "online" }];
  const { box, say } = setup({ hub: { peers: twins } });
  await assert.rejects(say("dev-2"), /2 sessions have the name "dev-2"\. Use the address of one: pi-infra-0002@op \(.*; dev-2@desk \(/);
  assert.deepEqual([await box.find("dev-2"), await box.find("otto"), await box.find("dev-1"), await box.find("#infra")], [["pi-infra-0002@op", "dev-2@desk"], ["pi-old-0006@op"], [], []]);
});

test("a long address is a session like any other", async () => {
  const long = `mira@${"m".repeat(60)}`;
  const peers = [PEERS[0], { address: "mira@desk", handle: "beta", status: "online" }, { address: long, handle: "alpha", status: "online" }];
  const { client, say } = setup({ hub: { peers } });
  await assert.rejects(say("mira"), /2 sessions have the name "mira"/);
  for (const to of [long, "alpha"]) assert.match(await say(to), new RegExp(`^Sent to ${long}`), to);
  assert.deepEqual(client.calls.filter(([name]) => name === "send").map(([, { to }]) => to), [long, long]);
});

test("a channel that refuses gets nothing, and neither does #general", async () => {
  for (const [status, reason] of [[409, /channel is archived/], [404, /too old to start a thread in a channel\. "#general" takes it/]]) {
    const { client, say } = setup();
    client.startThreadIn = async () => { throw new PostboxHttpError(status, status === 409 ? "channel is archived" : ""); };
    await assert.rejects(say("#infra", "Secret plan."), (err) => reason.test(err.message) && /^The thread "Secret plan\." was not sent: /.test(err.message));
    assert.deepEqual([client.threads.size, client.names().filter((name) => /Thread|Message|send/.test(name))], [0, []]);
  }
});

test("a lost receipt of an answer, a post or a new thread says that it can be there", async () => {
  const { client, say } = setup();
  const lost = async () => { throw new TypeError("fetch failed"); };
  const thread = client.addThread({ record: handover("pi-dev-0001@op") });
  client.reply = lost;
  await assert.rejects(say("ask:7", "8080"), /^Error: Your answer has no receipt, so it can be there already: /);
  client.postMessage = lost;
  await assert.rejects(say(thread.id), /^Error: The post on "T" has no receipt, so it can be there already: fetch failed\. You have this thread now: do its work\.$/);
  let tries = 0;
  client.startThreadIn = async () => { throw (tries += 1) === 1 ? new TypeError("fetch failed") : new PostboxHttpError(429, "slow down"); };
  await assert.rejects(say("#infra"), /^Error: The thread "Hello\." has no receipt, so it can be there already: fetch failed/, "the second refusal does not undo the first try");
});

test("a new thread keeps its link when its watch or its first post fails", async () => {
  const { client, box, say } = setup({ subscribeReply: () => { throw new Error("the disk is full"); } });
  const told = await say("#infra");
  const [thread] = client.threads.values();
  assert.equal((await box.send({ to: "#infra", text: "Hi." })).details.warning, "no answer comes by itself");
  assert.equal(told, `Started the thread "Hello." in #infra: https://hub.example/#/thread/${thread.id} No answer comes to you by itself (the disk is full). Read the thread later with postbox_read.`);
  client.postMessage = async () => { throw new PostboxHttpError(429, "slow down"); };
  await assert.rejects(say("#infra"), (err) => {
    const id = [...client.threads.keys()].at(-1);
    assert.match(err.message, /^The first post was not sent: .*slow down\. Its thread is there: /);
    return err.message.includes(`/#/thread/${id}. Read it, and send the text to "${id}" if it is empty. No answer comes`);
  });
});

test("an address goes to the hub as it is, and the text gives the hub's note", async () => {
  const { client, box, say } = setup();
  assert.equal(await say("bob@mac"), "Sent to bob@mac. An answer comes to you as a message.");
  assert.deepEqual(client.names(), ["send"], "without the list of sessions");
  const note = "No session is registered with this name now. The message waits until one reads it under this name. Names near it: pi-infra-0002@op.";
  client.send = async () => ({ status: "queued", message_id: "m1", note });
  assert.equal(await say(["pi-infra-0003@op", "bob@mac"]), `pi-infra-0003@op: ${note}\nbob@mac: ${note}`);
  assert.equal((await box.send({ to: ["pi-infra-0003@op", "bob@mac"], text: "Hi." })).details.warning, "waits for pi-infra-0003@op, waits for bob@mac");
});

test("the owner and this session are no targets", async () => {
  const { say } = setup();
  for (const name of ["owner", "the user", "Human"]) await assert.rejects(say(name), /ask with publish\(\{ title, fields \}\)/, name);
  for (const name of ["dev-1", "me", "pi-dev-0001", "pi-dev-0001@op"]) await assert.rejects(say(name), new RegExp(`"${name}" is this session`), name);
  await assert.rejects(say("none"), /no place for a message/);
  const twins = [...PEERS, { address: "x@op", name: "x", machine: "op", handle: "dev-9", label: "dev-1", status: "online" }, { address: "y@op", name: "y", machine: "op", handle: "dev-8", label: "me", status: "offline" }];
  for (const name of ["dev-1", "me"]) await assert.rejects(setup({ hub: { peers: twins } }).say(name), new RegExp(`"${name}" is this session`), "my handle, and a name that an ended session also has");
  await assert.rejects(setup({ hub: { peers: twins.slice(1) } }).say("dev-1"), /"dev-1" is this session/, "also when this session is not on the list");
});

test("ask: answers that question, and no other name can take the answer", async () => {
  const { client, say } = setup();
  const ask = uuid(90);
  client.asks.set(ask, {});
  assert.equal(await say(`ask:${ask}`, "8080", { extra: ["dev-2", `ask:${ask}`] }), "The agent that asked has your answer.");
  assert.deepEqual(client.calls, [["reply", { askId: ask, text: "8080" }]], "one call, and no search for a name");
  await assert.rejects(say(`ask:${ask}`, "8081"), /^Error: Your answer was not sent: this question is closed\. It has an answer, or its time is over\./);
  await assert.rejects(say([`ask:${ask}`, "dev-2"]), /An answer goes to one question/);
  assert.match(await say("dev-2", "And use TLS."), /^Sent to pi-infra-0002@op/, "a name is always a message");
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
  assert.match(await say("#general"), /in #general/);
});

test("a list posts on the channel and wakes the named sessions", async () => {
  const { client, box, say } = setup();
  assert.match(await say(["#infra", "dev-2"], "Please look."), /Woke pi-infra-0002@op\./);
  assert.deepEqual(posts(client)[0].wake, ["pi-infra-0002@op"]);
  const { text, details } = await box.send({ to: ["#infra", "dev-2", "bob@mac"], text: "Please look." });
  assert.match(text, /Woke pi-infra-0002@op\. Not woken: bob@mac \(no agent has this name now\)\./);
  assert.equal(details.warning, "not woken: bob@mac");
  await assert.rejects(say(["#infra", "#postbox"]), /one thread or channel/);
});

test("a thread is found by ID, link or a page on it", async () => {
  const { client, say } = setup();
  const thread = client.addThread({ title: "Release 1.4", slug: "release-1-4", record: { state: { phase: "inbox" } } });
  const { artifact } = await client.publishArtifact({ title: "Plan", kind: "markdown", threadId: thread.id });
  for (const to of [thread.id, `https://hub.example/#/thread/${thread.id}`, `https://hub.example/a/${artifact.id}`]) {
    assert.match(await say(to), /^Posted on "(Release 1\.4|Plan)"\.$/, to);
  }
  assert.equal(thread.messages.length, 3);
  await assert.rejects(say(uuid(999)), /no thread and no page with the ID/);
  const loose = await client.publishArtifact({ title: "Loose", kind: "markdown" });
  await assert.rejects(say(loose.artifact.id), /This page has no thread/);
});

test("a post wakes the sessions that it names, and a step wakes nobody else", async () => {
  const { client, say } = setup();
  const thread = client.addThread({ record: { state: { phase: "inbox" } } });
  assert.equal(await say(thread.id, "2/5 Run the tests"), 'Posted on "T".');
  assert.match(await say([thread.id, "pi-infra-0002@op"], "Done."), /Woke pi-infra-0002@op\./);
  assert.match(await say([thread.id, "dev-2"], "3/5 Read the log"), /Woke pi-infra-0002@op\./);
  assert.deepEqual(posts(client).map(({ kind, wake }) => [kind, wake]), [["progress", undefined], ["message", ["pi-infra-0002@op"]], ["progress", ["pi-infra-0002@op"]]]);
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
  await assert.rejects(say("take:dev-2"), /"take:" goes with the ID or the link of a thread/);
});

test("a run without an inbox says that no answer comes", async () => {
  const { client, watches, say } = setup({ listening: () => false });
  assert.match(await say("dev-2"), /This run cannot receive an answer\.$/);
  await say("#infra");
  assert.deepEqual(watches, []);
  client.send = async () => { throw new PostboxHttpError(403, "the sender is not registered"); };
  await assert.rejects(say("dev-2"), /^Error: The message to pi-infra-0002@op .* was not sent: this run has no address on Postbox, .* message\(\{ to: \["#channel", "mira"\], text \}\)\.$/);
});

test("titles: the first line, without marks, cut between words", () => {
  assert.equal(titleOf("\n\n- **Fix** `x`\nmore"), "Fix x");
  const long = titleOf("word ".repeat(60));
  assert.ok(long.length <= 100 && long.endsWith("word…"), long);
});
