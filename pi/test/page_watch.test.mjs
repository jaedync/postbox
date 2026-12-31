// Which answers and comments reach the session that published a page, on a real hub: also after an update by another
// session with the same login, after a restart, and when the save of the watch fails.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

import { startHub, until } from "./helpers/live_hub.mjs";

const form = { title: "Go?", fields: [{ label: "Go?", type: "confirm" }] };
/** The answers that reached the agent of a session: "<revision of the form> <gate>". */
const answers = (session) => session.texts().filter((text) => text.includes("form answered")).map((text) => `${/\brev(?:ision)? (\d+)/.exec(text)?.[1]} ${/gate: (\w+)/.exec(text)?.[1]}`);

async function setup(t) {
  const hub = await startHub(t);
  let marks = 0;
  return {
    hub,
    async answer({ details: { artifact, revision } }, go) {
      const route = `/api/artifacts/${artifact.id}/answers`;
      const { server_rev: rev } = await hub.owner.httpJson("GET", route);
      return hub.owner.httpJson("POST", route, { expected_rev: rev, artifact_rev: revision.rev, answers: { go } });
    },
    /** The hub sends its events in order, so what reached a session before this message is all of it. */
    async settled(...sessions) {
      const mark = `mark ${marks += 1}`;
      for (const session of sessions) await hub.owner.send({ to: session.client.peer, text: mark });
      await until(mark, () => sessions.every((session) => session.texts().some((text) => text.includes(mark))));
    },
  };
}

test("an answer goes to the session that published this revision, with its corrections, also after a restart", async (t) => {
  const { hub, answer, settled } = await setup(t);
  const entries = [];
  const [ana, ben] = [await hub.session("ana@desk", { principal: "team", entries }), await hub.session("ben@desk", { principal: "team" })];
  const first = await ana.call("publish", form);
  await answer(first, true);
  await answer(first, false);
  await settled(ana, ben);
  assert.deepEqual([answers(ana), answers(ben)], [["1 approved", "1 withdrawn"], []], "the withdrawal of an approval counts too");
  const second = await ben.call("publish", { ...form, text: "Another plan.", update: first.details.artifact.id });
  assert.equal(second.details.asks, true, second.text);
  ana.crash();
  await answer(second, true);
  const again = await hub.session("ana@desk", { principal: "team", entries });
  await answer(second, false);
  await settled(again, ben);
  assert.deepEqual([answers(again), answers(ben)], [[], ["2 approved", "2 withdrawn"]], "neither on replay nor live");
});

test("a page has one watch in each session, and it follows the updates over a restart", async (t) => {
  const { hub, answer, settled } = await setup(t);
  const entries = [];
  const first = await hub.session("me@desk", { entries });
  const page = await first.call("publish", { title: "Plan", text: "# Plan" });
  const asked = await first.call("publish", form);
  await first.stop();
  const again = await hub.session("me@desk", { entries });
  assert.equal(again.watches().length, 2);
  let last;
  for (const text of ["two", "three"]) {
    await again.call("publish", { text, update: page.details.artifact.id });
    last = await again.call("publish", { ...form, text, update: asked.details.artifact.id });
  }
  assert.deepEqual(again.watches().map((target) => [target.artifact_id, target.artifact_rev]).sort(), [[page.details.artifact.id, 3], [asked.details.artifact.id, 3]].sort());
  await answer(last, true);
  await settled(again);
  assert.deepEqual(answers(again), ["3 approved"]);
  await again.stop();
  assert.deepEqual((await hub.session("me@desk", { entries })).watches().map(({ artifact_rev: rev }) => rev), [3, 3], "the ledger has one for each page");
});

test("a form also brings the comments on its page and the words of the owner on its thread, and an update loses none", async (t) => {
  const { hub, settled } = await setup(t);
  const entries = [];
  const session = await hub.session("me@desk", { entries });
  const asked = await session.call("publish", form);
  const { id, thread_id: thread } = asked.details.artifact;
  const comment = (body) => hub.owner.httpJson("POST", `/api/artifacts/${id}/comments`, { anchor_kind: "artifact", anchor_target: "page", body });
  await comment("What is the scope?");
  await hub.owner.postMessage(thread, { kind: "reply", body: "Which plan?" });
  await settled(session);
  const has = (one, words) => one.texts().filter((text) => text.includes(words)).length;
  assert.deepEqual([has(session, "What is the scope?"), has(session, "Which plan?")], [1, 1]);
  session.crash();
  await comment("While you were away.");
  const again = await hub.session("me@desk", { entries });
  await again.call("publish", { ...form, text: "All of it.", update: id });
  await until("the comment before the update", () => has(again, "While you were away."));
  await settled(again);
  assert.deepEqual(["What is the scope?", "Which plan?", "While you were away."].map((words) => has(again, words)), [0, 0, 1]);
});

test("a session goes on with the watches of the versions before", async (t) => {
  const { hub, answer, settled } = await setup(t);
  const entries = [];
  const writer = await hub.session("me@desk", { entries });
  const [thread, artifact, both] = [await writer.call("publish", form), await writer.call("publish", form), await writer.call("publish", form)];
  const old = (key, target) => ({ type: "custom", customType: "postbox-subscription", data: { op: "add", key, target, since: 0, once: false, sessionId: "me@desk" } });
  const targets = [
    { kind: "human_thread", thread_id: thread.details.artifact.thread_id },
    { kind: "artifact", artifact_id: artifact.details.artifact.id },
    { kind: "human_thread", thread_id: both.details.artifact.thread_id, artifact_id: both.details.artifact.id },
  ];
  writer.crash();
  entries.splice(0, entries.length, ...targets.map((target, i) => old(`old-${i}`, target)));
  const session = await hub.session("me@desk", { entries });
  for (const published of [thread, artifact, both]) await answer(published, true);
  await until("three answers", () => answers(session).length === 3);
  const updated = await session.call("publish", { ...form, text: "Again.", update: both.details.artifact.id });
  assert.equal(updated.details.asks, true, updated.text);
  assert.deepEqual(session.watches().map(({ kind }) => kind).sort(), ["artifact", "artifact", "artifact"], "the new watch takes the place of the old one");
  await answer(updated, false);
  await settled(session);
  assert.deepEqual(answers(session), ["1 approved", "1 approved", "1 approved", "2 declined"]);
});

test("a watch that cannot be saved does not lose the link of a page or a thread", async (t) => {
  const { hub } = await setup(t);
  const entries = [];
  const session = await hub.session("me@desk", { entries });
  entries.push = () => { throw new Error("the disk is full"); };
  const page = await session.call("publish", form);
  assert.equal(page.error, false, page.text);
  assert.match(page.text, /\/a\/[0-9a-f-]{36}\nNo answer comes to you by itself/);
  const post = await session.message("#general", "Release 5 is ready.");
  assert.equal(post.error, false, post.text);
  assert.match(post.text, /\/#\/thread\/[0-9a-f-]{36} No answer comes to you by itself/);
  assert.equal((await hub.owner.listThreads()).length, 2);
});

test("a form that the owner cannot answer now does not say that it asks", async (t) => {
  const { hub, answer } = await setup(t);
  const session = await hub.session("me@desk");
  const to = (await session.message("#general", "Release 5 is ready.")).details.thread_id;
  const first = await session.call("publish", { ...form, title: "First?", to });
  assert.deepEqual([first.details.asks, first.details.artifact.thread_id], [true, to], first.text);
  await answer(first, true);
  const second = await session.call("publish", { ...form, title: "Second?", to });
  assert.deepEqual([second.details.asks, second.details.artifact.thread_id], [true, to], second.text);
  const late = await session.call("publish", { ...form, text: "Again.", update: first.details.artifact.id });
  assert.deepEqual([late.error, late.details.asks, late.details.warning], [false, false, "no open question"], late.text);
});

test("of two updates that cross, the newer one keeps the watch and the older one says that it was replaced", async (t) => {
  const { hub, answer, settled } = await setup(t);
  const entries = [];
  const session = await hub.session("me@desk", { entries });
  const update = (await session.call("publish", form)).details.artifact.id;
  const upload = session.client.publishArtifact;
  let third;
  session.client.publishArtifact = async (input) => {
    session.client.publishArtifact = upload;
    const receipt = await upload.call(session.client, input);
    third = await session.call("publish", { ...form, text: "Third.", update }); // All of it, before the receipt of the second one.
    return receipt;
  };
  const second = await session.call("publish", { ...form, text: "Second.", update });
  assert.match(second.text, /^Updated "Go\?": \S+\nRevision 3 took the place of this one, revision 2\./);
  assert.deepEqual([second.details.asks, second.details.warning, third.details.asks], [false, "replaced by revision 3", true]);
  assert.deepEqual(session.watches().map(({ artifact_rev: rev }) => rev), [3]);
  await answer(third, true);
  await settled(session);
  session.crash();
  const again = await hub.session("me@desk", { entries });
  await answer(third, false);
  await settled(again);
  assert.deepEqual([answers(session), answers(again)], [["3 approved"], ["3 withdrawn"]]);
});

test("an update of another session makes this one replaced, not asked", async (t) => {
  const { hub } = await setup(t);
  const [ana, ben] = [await hub.session("ana@desk", { principal: "team" }), await hub.session("ben@desk", { principal: "team" })];
  const upload = ana.client.publishArtifact;
  ana.client.publishArtifact = async (input) => {
    const receipt = await upload.call(ana.client, input);
    await ben.call("publish", { ...form, text: "Another plan.", update: receipt.artifact.id });
    return receipt;
  };
  const first = await ana.call("publish", form);
  assert.match(first.text, /^Published .*\nRevision 2 took the place of this one, revision 1\. The owner answers the newest revision, and that answer goes to the session that published it\./);
  assert.equal(first.details.asks, false);
});

for (const kind of ["artifact", "human_thread"]) test(`an old watch on ${kind} brings no approval for a revision that it cannot prove`, async (t) => {
  const { hub, answer, settled } = await setup(t);
  const [ana, ben] = [await hub.session("ana@desk", { principal: "team" }), await hub.session("ben@desk", { principal: "team" })];
  const first = await ana.call("publish", form);
  const { id, thread_id } = first.details.artifact;
  const second = await ben.call("publish", { ...form, text: "Delete all of it.", update: id });
  ana.crash();
  const watch = { type: "custom", customType: "postbox-subscription", data: { op: "add", key: "old", target: kind === "artifact" ? { kind, artifact_id: id } : { kind, thread_id }, since: 0, once: false, sessionId: "ana@desk" } };
  const published = { type: "message", message: { role: "toolResult", toolName: "postbox_publish", isError: false, content: [], details: first.details } };
  const notice = /^\[Postbox\] An earlier version of Postbox watched .* none counts as an approval\./;

  const [unknown, proven] = [[watch], [published, watch]];
  const blind = await hub.session("ana@desk", { principal: "team", entries: unknown });
  assert.equal(blind.texts().filter((text) => notice.test(text)).length, 1, "the agent hears why");
  await answer(second, true);
  await hub.owner.postMessage(thread_id, { kind: "reply", body: "In my words." });
  await settled(blind);
  assert.deepEqual([answers(blind), blind.texts().some((text) => text.includes("In my words."))], [[], kind === "human_thread"]);
  blind.crash();
  const later = await hub.session("ana@desk", { principal: "team", entries: unknown });
  assert.equal(later.texts().some((text) => notice.test(text)), false, "one time");
  later.crash();

  const bound = await hub.session("ana@desk", { principal: "team", entries: proven });
  assert.deepEqual(bound.watches().map(({ artifact_id, artifact_rev }) => [artifact_id, artifact_rev]), [[id, 1]], "its transcript has the revision");
  await answer(second, false);
  await settled(bound);
  assert.deepEqual([answers(bound), bound.texts().some((text) => notice.test(text))], [[], false]);
});

for (const op of ["add", "retire", "delivered"]) test(`an old watch gets its revision also when the file does not take the record "${op}" at first`, async (t) => {
  const { hub, answer, settled } = await setup(t);
  const [ana, ben] = [await hub.session("ana@desk", { principal: "team" }), await hub.session("ben@desk", { principal: "team" })];
  const first = await ana.call("publish", form);
  const { id, thread_id } = first.details.artifact;
  const second = await ben.call("publish", { ...form, text: "Delete all of it.", update: id });
  await answer(second, true);
  ana.crash();
  const record = (data) => ({ type: "custom", customType: "postbox-subscription", data: { sessionId: "ana@desk", ...data } });
  const entries = [
    { type: "message", message: { role: "toolResult", toolName: "postbox_publish", isError: false, content: [], details: first.details } },
    record({ op: "add", key: "old", target: { kind: "artifact", artifact_id: id }, since: 0, once: false }),
    // The older version saved the approval of the other revision, and did not show it.
    ...(op === "delivered" ? [record({ op: "pending", key: "old", seq: 999, id: "saved", event: { kind: "form_answered", artifact_id: id, artifact_rev: 2, thread_id, gate_decision: "approved", via: "human", seq: 999 } })] : []),
  ];
  let refused = 0;
  const refuse = (data) => data.op === op && !data.auto && refused < 2 && Boolean(refused += 1);
  const bound = await hub.session("ana@desk", { principal: "team", entries, refuse });
  await until("one watch, with its revision", () => refused === 2 && bound.listens() && bound.watches().length === 1);
  assert.deepEqual(bound.watches().map(({ artifact_rev: rev }) => rev), [1]);
  await answer(second, false);
  await settled(bound);
  assert.deepEqual(answers(bound), []);
});

for (const op of ["add", "delivered", "retire"]) test(`an old watch loses no answer when its window stops before the file takes the record "${op}"`, async (t) => {
  const { hub, answer, settled } = await setup(t);
  const [ana, ben] = [await hub.session("ana@desk", { principal: "team" }), await hub.session("ben@desk", { principal: "team" })];
  const first = await ana.call("publish", form);
  const { id, thread_id } = first.details.artifact;
  ana.crash();
  await answer(first, true);
  await answer(await ben.call("publish", { ...form, text: "Delete all of it.", update: id }), true);
  const record = (data) => ({ type: "custom", customType: "postbox-subscription", data: { sessionId: "ana@desk", key: "old", ...data } });
  const entries = [
    { type: "message", message: { role: "toolResult", toolName: "postbox_publish", isError: false, content: [], details: first.details } },
    record({ op: "add", target: { kind: "artifact", artifact_id: id }, since: 0, once: false }),
    record({ op: "pending", seq: 999, id: "saved", event: { kind: "form_answered", artifact_id: id, artifact_rev: 2, thread_id, gate_decision: "approved", via: "human", seq: 999 } }),
  ];
  const stopped = await hub.session("ana@desk", { principal: "team", entries, wait: false, refuse: (data) => data.op === op && !data.auto });
  await until("the file refused it", () => stopped.errors.includes("the subscription was not saved"));
  stopped.crash();
  const next = await hub.session("ana@desk", { principal: "team", entries });
  await until("the answer", () => answers(next).length);
  await settled(next);
  assert.deepEqual([answers(next), next.watches().map(({ artifact_rev: rev }) => rev)], [["1 approved"], [1]]);
});

test("an approval that an old watch had saved and not shown is checked too", async (t) => {
  const { hub, answer, settled } = await setup(t);
  const [ana, ben] = [await hub.session("ana@desk", { principal: "team" }), await hub.session("ben@desk", { principal: "team" })];
  const first = await ana.call("publish", form);
  const { id } = first.details.artifact;
  ana.crash();
  const second = await ben.call("publish", { ...form, text: "Delete all of it.", update: id });
  await answer(second, true);
  const { event } = await ben.client.httpJson("GET", `/api/wait?artifact_id=${id}&since=0&timeout_ms=1000&kind=form_answered`);
  const saved = (data) => ({ type: "custom", customType: "postbox-subscription", data: { sessionId: "ana@desk", key: "old", ...data } });
  const entries = [saved({ op: "add", target: { kind: "artifact", artifact_id: id }, since: 0, once: false }), saved({ op: "pending", seq: event.seq, id: "wake-1", event })];
  assert.equal(event.kind, "form_answered");
  const again = await hub.session("ana@desk", { principal: "team", entries });
  await settled(again);
  assert.deepEqual(answers(again), []);
});

test("of two old watches on one form, neither brings a saved answer to another revision, and no answer gets lost", async (t) => {
  const { hub, answer, settled } = await setup(t);
  const ben = await hub.session("ben@desk", { principal: "team" });
  const saved = [
    { one: ["right"] }, { two: ["right"] }, { one: ["right"], two: ["right"] },
    { one: ["wrong"] }, { two: ["wrong"] }, { one: ["wrong"], two: ["wrong"] },
    { one: ["right"], two: ["wrong"] }, { one: ["wrong"], two: ["right"] }, { one: ["right", "wrong"], two: ["wrong"] },
  ];
  for (const [place, wakes] of saved.entries()) {
    const name = `ana${place}@desk`;
    const ana = await hub.session(name, { principal: "team" });
    const first = await ana.call("publish", form);
    ana.crash();
    const { id } = first.details.artifact;
    await answer(first, true);
    await answer(await ben.call("publish", { ...form, text: "Delete all of it.", update: id }), true);
    const next = async (since) => (await ben.client.httpJson("GET", `/api/wait?artifact_id=${id}&since=${since}&timeout_ms=1000&kind=form_answered`)).event;
    const right = await next(0);
    const events = { right, wrong: await next(right.seq) };
    assert.deepEqual([events.right.artifact_rev, events.wrong.artifact_rev], [1, 2]);
    const record = (data) => ({ type: "custom", customType: "postbox-subscription", data: { sessionId: name, ...data } });
    const entries = [
      { type: "message", message: { role: "toolResult", toolName: "postbox_publish", isError: false, content: [], details: first.details } },
      ...["one", "two"].map((key) => record({ op: "add", key, target: { kind: "artifact", artifact_id: id }, since: 0, once: false })),
      ...Object.entries(wakes).flatMap(([key, which]) => which.map((what) => record({ op: "pending", key, seq: events[what].seq, id: `wake-${what}`, event: events[what] }))),
    ];
    const again = await hub.session(name, { principal: "team", entries });
    await until("the answer", () => answers(again).length);
    await settled(again);
    assert.deepEqual([answers(again), again.watches().map(({ artifact_rev: rev }) => rev)], [["1 approved"], [1]], JSON.stringify(wakes));
    again.crash();
  }
});

test("a saved answer to the right revision arrives also when the hub does not have it any more, next to one to another revision", async (t) => {
  const [before, now] = [await setup(t), await setup(t)];
  const ben = await before.hub.session("ben@desk", { principal: "team" });
  const words = { kind: "thread_reply", via: "human", body: "In my words." };
  for (const [place, wakes] of [
    { one: ["right"], two: ["wrong"] }, { one: ["wrong"], two: ["right"] }, { one: ["right", "wrong"] }, { one: ["wrong", "right"], two: ["wrong", "right"] },
    { one: ["words", "right", "wrong"] },
  ].entries()) for (const isReset of [false, true]) {
    const name = `ana${place}${isReset ? "r" : ""}@desk`;
    const ana = await before.hub.session(name, { principal: "team" });
    const first = await ana.call("publish", form);
    ana.crash();
    const { id, thread_id } = first.details.artifact;
    await before.answer(first, true);
    await before.answer(await ben.call("publish", { ...form, text: "Delete all of it.", update: id }), true);
    const next = async (since) => (await ben.client.httpJson("GET", `/api/wait?artifact_id=${id}&since=${since}&timeout_ms=1000&kind=form_answered`)).event;
    const right = await next(0);
    const events = { right, wrong: await next(right.seq), words: { ...words, thread_id, seq: right.seq - 1 } };
    assert.deepEqual([events.right.artifact_rev, events.wrong.artifact_rev], [1, 2]);
    const record = (data) => ({ type: "custom", customType: "postbox-subscription", data: { sessionId: name, ...data } });
    // The numbers of the other database are higher than those of this one, or the client cannot see that it is another one.
    const far = isReset ? 1_000_000 : 0;
    const entries = [
      { type: "message", message: { role: "toolResult", toolName: "postbox_publish", isError: false, content: [], details: first.details } },
      ...(isReset ? [record({ op: "add", key: `auto-peer:${name}`, target: { kind: "peer", peer: name }, since: far, once: false, auto: true })] : []),
      ...Object.keys(wakes).map((key) => record({ op: "add", key, target: { kind: "human_thread", thread_id }, since: 0, once: false })),
      ...Object.entries(wakes).flatMap(([key, which]) => which.map((what) =>
        record({ op: "pending", key, seq: far + events[what].seq, id: `wake-${what}`, event: { ...events[what], seq: far + events[what].seq } }))),
    ];
    const again = await now.hub.session(name, { principal: "team", entries });
    await now.settled(again);
    const said = again.texts().filter((text) => text.includes("In my words.")).length;
    assert.deepEqual([answers(again), said, again.watches().map(({ artifact_rev: rev }) => rev)], [["1 approved"], Number(wakes.one.includes("words")), [1]], JSON.stringify({ wakes, isReset }));
    again.crash();
    const later = await now.hub.session(name, { principal: "team", entries });
    await now.settled(later);
    assert.deepEqual([answers(later), later.texts().some((text) => text.includes("In my words."))], [[], false], "one time");
    later.crash();
  }
});

test("an old watch that moves to another address brings no answer a second time", async (t) => {
  const { hub, answer, settled } = await setup(t);
  await hub.peer("old@desk", undefined, "team"); // The older client still runs, so this session gets another address.
  const [ana, ben] = [await hub.session("ana@desk", { principal: "team" }), await hub.session("ben@desk", { principal: "team" })];
  const first = await ana.call("publish", form);
  await ana.stop();
  await answer(first, true);
  const { id, thread_id } = first.details.artifact;
  await answer(await ben.call("publish", { ...form, text: "Delete all of it.", update: id }), true);
  const next = async (since) => (await ben.client.httpJson("GET", `/api/wait?artifact_id=${id}&since=${since}&timeout_ms=1000&kind=form_answered`)).event;
  const right = await next(0);
  const wrong = await next(right.seq);
  assert.deepEqual([right.artifact_rev, wrong.artifact_rev], [1, 2]);
  const record = (data) => ({ type: "custom", customType: "postbox-subscription", data: { sessionId: "session", ...data } });
  const file = path.join(hub.dir, "session.jsonl");
  fs.writeFileSync(file, [
    { type: "message", message: { role: "toolResult", toolName: "postbox_publish", isError: false, content: [], details: first.details } },
    record({ op: "add", key: "auto-peer:old@desk", target: { kind: "peer", peer: "old@desk" }, since: 0, once: false, auto: true }),
    record({ op: "add", key: "old", target: { kind: "human_thread", thread_id }, since: 0, once: false }),
    record({ op: "pending", key: "old", seq: right.seq, id: "wake-right", event: right }),
    record({ op: "delivered", seq: right.seq, id: "wake-right" }),
    record({ op: "pending", key: "old", seq: wrong.seq, id: "wake-wrong", event: wrong }),
  ].map((entry, id) => JSON.stringify({ ...entry, id: `${id}` }) + "\n").join(""));
  for (let start = 0; start < 2; start += 1) {
    const again = await hub.window(file);
    assert.notEqual(again.client.peer, "old@desk");
    await settled(again);
    assert.deepEqual([answers(again), again.watches().map(({ artifact_rev: rev }) => rev)], [[], [1]]);
    await again.stop();
  }
});

test("an old watch on a thread without a form brings the words of the owner, and no approval of a later form", async (t) => {
  const { hub, answer, settled } = await setup(t);
  const [ana, ben] = [await hub.session("ana@desk"), await hub.session("ben@desk")];
  const { thread_id } = (await ana.message("#general", "Release 5 is ready.")).details;
  ana.crash();
  const entries = [{ type: "custom", customType: "postbox-subscription", data: { op: "add", key: "old", target: { kind: "human_thread", thread_id }, since: 0, once: false, sessionId: "ana@desk" } }];
  const again = await hub.session("ana@desk", { entries });
  const asked = await ben.call("publish", { ...form, to: thread_id });
  assert.equal(asked.details.asks, true, asked.text);
  await answer(asked, true);
  await hub.owner.postMessage(thread_id, { kind: "reply", body: "In my words." });
  await settled(again, ben);
  assert.deepEqual([answers(again), answers(ben)], [[], ["1 approved"]]);
  assert.deepEqual(["In my words.", "An earlier version"].map((words) => again.texts().filter((text) => text.includes(words)).length), [1, 0]);
});
