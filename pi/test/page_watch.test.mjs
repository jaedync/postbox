// Which answers and comments reach the session that published a page, on a real hub: also after an update by another
// session with the same login, after a restart, and when the save of the watch fails.
import test from "node:test";
import assert from "node:assert/strict";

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
  assert.deepEqual(session.watches().map(({ kind }) => kind).sort(), ["artifact", "artifact", "human_thread"], "the new watch takes the place of the old one");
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
