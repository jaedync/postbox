// Where a message, an answer and a form go, on a real hub. A client in memory cannot show these faults: the hub decides
// who has an address, which question is open, and which form a gate belongs to.
import test from "node:test";
import assert from "node:assert/strict";

import { startHub, until } from "./helpers/live_hub.mjs";

/** The destination that a question names for its answer. */
const answerTo = (text) => /message\(\{ to: "(ask:[^"]+)", text \}\)/.exec(text)?.[1];
const question = (session, words) => until(`the question "${words}"`, () => session.texts().find((text) => text.includes(words)));
const settled = (promise) => promise.then(({ reply }) => reply, (err) => `no answer: ${err.code}`);

test("an address with the same letters and another case is another session", async (t) => {
  const hub = await startHub(t);
  const [big, small] = [await hub.peer("Sally@desk"), await hub.peer("sally@desk")];
  const session = await hub.session("me@desk");
  assert.match((await session.message("sally@desk", "for small")).text, /^Sent to /);
  assert.deepEqual([await big.inbox(), await small.inbox()], [[], ["for small"]]);
  assert.match((await session.message("SALLY@desk", "for nobody")).text, /^SALLY@desk: No session is registered with this name now/);
  assert.deepEqual([await big.inbox(), await small.inbox()], [[], []], "no session with a name like it gets the message");
});

test("an answer goes to the question that it names, and to no other one", async (t) => {
  const hub = await startHub(t);
  const [mac, desk] = [await hub.peer("mira@mac"), await hub.peer("mira@desk")];
  const session = await hub.session("me@desk");
  const asks = [[mac, "what port?"], [mac, "what project?"], [desk, "what color?"]]
    .map(([asker, text]) => settled(asker.ask({ to: "me@desk", text, timeoutMs: 4000 })));
  const port = await question(session, "what port?");
  await question(session, "what project?");
  await question(session, "what color?");
  assert.equal((await session.message(answerTo(port), "8080")).text, "The agent that asked has your answer.");
  assert.deepEqual(await Promise.all(asks), ["8080", "no answer: timeout", "no answer: timeout"]);
  assert.deepEqual([await mac.inbox(), await desk.inbox()], [[], []], "an answer is no message as well");
  const late = await session.message(answerTo(port), "8081");
  assert.equal(late.error, true);
  assert.match(late.text, /^Your answer was not sent: this question is closed/);
});

test("a question that the agent read and did not answer stays open after a restart", async (t) => {
  const hub = await startHub(t);
  const asker = await hub.peer("mira@mac");
  const entries = [];
  const first = await hub.session("me@desk", { entries });
  const answer = settled(asker.ask({ to: "me@desk", text: "what port?", timeoutMs: 20_000 }));
  const to = answerTo(await question(first, "what port?"));
  first.crash();
  const again = await hub.session("me@desk", { entries });
  assert.equal((await again.message(to, "8080")).text, "The agent that asked has your answer.");
  assert.equal(await answer, "8080");
});

test("a second question on a thread has a gate of its own, and each session gets only its own answers", async (t) => {
  const hub = await startHub(t);
  const [ana, ben] = [await hub.session("ana@desk"), await hub.session("ben@desk")];
  const { thread } = (await ana.message("#general", "Release 5 is ready.")).details;
  const form = (label) => ({ title: label, to: thread.id, fields: [{ label, type: "confirm" }] });
  const first = await ana.call("publish", form("Delete the old data?"));
  const refused = await ben.call("publish", form("Publish release 5?"));
  assert.equal(refused.error, true);
  assert.match(refused.text, /^Nothing was published: ".*" takes no question now\. Leave "to" out/);
  const second = await ben.call("publish", { ...form("Publish release 5?"), to: undefined });
  assert.equal(first.details.artifact.thread_id, thread.id);
  assert.notEqual(second.details.artifact.thread_id, thread.id);
  const decide = async (published, value) => {
    const { artifact, revision } = published.details;
    const [field] = revision.payload.fields;
    return (await hub.owner.httpJson("POST", `/api/artifacts/${artifact.id}/answers`, { expected_rev: 0, artifact_rev: revision.rev, answers: { [field.id]: value } })).gate_decision;
  };
  assert.equal(await decide(second, true), "approved");
  assert.equal(await decide(first, false), "declined");
  const answers = (session) => session.texts().filter((text) => text.includes("form answered")).map((text) => /gate: (\w+)/.exec(text)[1]);
  await until("both answers", () => answers(ana).length && answers(ben).length);
  // The hub sends its events in order, so what follows here came after each answer.
  for (const { details } of [first, second]) await hub.owner.postMessage(details.artifact.thread_id, { kind: "reply", body: "That is all." });
  await until("the last post", () => [ana, ben].every((session) => session.texts().some((text) => text.includes("That is all."))));
  assert.deepEqual([answers(ana), answers(ben)], [["declined"], ["approved"]]);
});

test("the agent that started a topic gets its posts, and not the approval of another agent's form there", async (t) => {
  const hub = await startHub(t);
  const [ana, ben] = [await hub.session("ana@desk"), await hub.session("ben@desk")];
  const { thread } = (await ana.message("#general", "Release 5 is ready.")).details;
  const { artifact, revision } = (await ben.call("publish", { title: "Go?", to: thread.id, fields: [{ label: "Go?", type: "confirm" }] })).details;
  assert.equal(artifact.thread_id, thread.id);
  await hub.owner.httpJson("POST", `/api/artifacts/${artifact.id}/answers`, { expected_rev: 0, artifact_rev: revision.rev, answers: { go: true } });
  await until("the answer", () => ben.texts().some((text) => text.includes("gate: approved")));
  await hub.owner.postMessage(thread.id, { kind: "reply", body: "Well done." });
  await until("the post", () => ana.texts().some((text) => text.includes("Well done.")));
  assert.equal(ana.texts().some((text) => text.includes("form answered")), false);
});

test("a question about a report has its own thread, and can get an approval", async (t) => {
  const hub = await startHub(t);
  const session = await hub.session("me@desk");
  const report = await session.call("publish", { title: "Plan", text: "# Plan" });
  const question = { title: "Go?", fields: [{ label: "Go?", type: "confirm" }] };
  const refused = await session.call("publish", { ...question, to: report.details.artifact.thread_id });
  assert.match(refused.text, /^Nothing was published: "Plan" takes no question now/);
  const asked = await session.call("publish", question);
  const { artifact, revision } = asked.details;
  const { gate_decision } = await hub.owner.httpJson("POST", `/api/artifacts/${artifact.id}/answers`, { expected_rev: 0, artifact_rev: revision.rev, answers: { go: true } });
  assert.equal(gate_decision, "approved");
  await until("the approval", () => session.texts().some((text) => text.includes("gate: approved")));
  await hub.owner.postMessage(artifact.thread_id, { kind: "reply", body: "Start on Monday." });
  await until("the comment of the owner", () => session.texts().some((text) => text.includes("Start on Monday.")));
});

test("take: gives a shared thread to one session, and the other one learns who has it", async (t) => {
  const hub = await startHub(t);
  const [ana, ben] = [await hub.session("ana@desk"), await hub.session("ben@desk")];
  const { thread } = (await ana.message("#general", "Who runs the tests?")).details;
  const results = await Promise.all([ana, ben].map((session) => session.message(`take:${thread.id}`, "I take it.")));
  const [won, lost] = results[0].error ? [results[1], results[0]] : results;
  assert.match(won.text, /You have this thread now: do its work\.$/);
  assert.match(lost.text, /^Not posted: .+ has this thread and does its work\.$/);
  assert.equal((await hub.owner.listMessages(thread.id)).filter(({ body }) => body === "I take it.").length, 1);
});

test("a run that receives no messages can post, and its tool says so", async (t) => {
  const hub = await startHub(t);
  const mira = await hub.session("mira@desk");
  const run = await hub.session("me@desk", { mode: "print" });
  const tool = run.tools.get("message");
  assert.match(tool.description, /This run cannot receive an answer\.$/);
  assert.doesNotMatch(tool.parameters.properties.to.description, /session \("/);
  const refused = await run.message("mira@desk", "Hi.");
  assert.match(refused.text, / was not sent: this run has no address on Postbox, .* message\(\{ to: \["#channel", "mira"\], text \}\)/);
  assert.match((await run.message(["#general", "mira@desk"], "The build is green.")).text, / Woke mira@desk\. This run cannot receive an answer\.$/);
  await until("the post", () => mira.texts().some((text) => text.includes("The build is green.")));
});

test("postbox_send still sends to one address, whatever its name means elsewhere", async (t) => {
  const hub = await startHub(t);
  const [owner, general] = [await hub.peer("owner@desk"), await hub.peer("general@desk")];
  const session = await hub.session("me@desk");
  for (const to of ["owner", "general", "owner@desk"]) assert.equal((await session.call("postbox_send", { to, text: `to ${to}` })).error, false);
  assert.deepEqual([await owner.inbox(), await general.inbox()], [["to owner", "to owner@desk"], ["to general"]]);
  assert.deepEqual(await session.client.listThreads(), []);
});

test("a message to an address that nobody has waits for the session that takes it", async (t) => {
  const hub = await startHub(t);
  const session = await hub.session("me@desk");
  assert.match((await session.message("mira@desk", "first")).text, /mira@desk.* The message waits/);
  assert.deepEqual(await (await hub.peer("mira@desk")).inbox(), ["first"]);
});

test("an address that the hub knows gets its message also when the session is not on the list", async (t) => {
  const hub = await startHub(t);
  await hub.peer("bob@mac");
  const session = await hub.session("me@desk");
  await hub.restart();
  const sent = await until("the session is back", async () => { const result = await session.message("bob@mac", "are you there?"); return !result.error && result; });
  assert.match(sent.text, /^Sent to bob@mac\. /);
  assert.deepEqual(await (await hub.peer("bob@mac")).inbox(), ["are you there?"]);
});

test("a channel that refuses gets no thread, and its title is in no other place", async (t) => {
  const hub = await startHub(t);
  await hub.owner.httpJson("POST", "/api/channels", { name: "secret" });
  const session = await hub.session("me@desk");
  const start = session.client.startThreadIn;
  // The owner archives the channel after this session looked at it.
  session.client.startThreadIn = async (...input) => {
    await hub.owner.httpJson("PATCH", "/api/channels/secret", { state: "archived" });
    return start.apply(session.client, input);
  };
  const sent = await session.message("#secret", "The key of the safe is 42.");
  assert.match(sent.text, /was not sent: .*archived/);
  await hub.owner.httpJson("PATCH", "/api/channels/secret", { state: "open" });
  const page = await session.call("publish", { title: "The key of the safe", text: "42", to: "#secret" });
  assert.deepEqual([sent.error, page.error], [true, true]);
  assert.deepEqual(await hub.owner.listThreads(), []);
  await hub.owner.httpJson("PATCH", "/api/channels/secret", { state: "open" });
  session.client.startThreadIn = start;
  const { details } = await session.message("#secret", "The key of the safe is 42.");
  const { placements } = await hub.owner.httpJson("GET", "/api/channels");
  assert.deepEqual([(await hub.owner.listThreads()).map(({ id }) => id), placements[details.thread_id]], [[details.thread_id], "secret"]);
});

test("the question of a peer names the tool that this session has", async (t) => {
  const hub = await startHub(t);
  const asker = await hub.peer("mira@mac");
  const session = await hub.session("me@desk", { foreign: ["message"] });
  const answer = settled(asker.ask({ to: "me@desk", text: "what port?", timeoutMs: 10_000 }));
  const text = await question(session, "what port?");
  assert.match(text, /postbox_message\(\{ to: "ask:/);
  assert.doesNotMatch(text, /(?<!postbox_)message\(/);
  assert.equal((await session.call("postbox_message", { to: answerTo(text), text: "8080" })).text, "The agent that asked has your answer.");
  assert.equal(await answer, "8080");
  assert.match((await session.call("postbox_read", { what: "mira@mac" })).text, /Write to it with postbox_message\(\{ to: "mira@mac"/);
});
