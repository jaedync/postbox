// Session files from before the hub knew sessions. Older clients chose a short random name, so two sessions can have the
// same address in their files. It must stay with the session that had it last.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";

import { startHub, until } from "./helpers/live_hub.mjs";

const X = "pi-dev-1111@desk";
const Y = "pi-dev-2222@desk";
const record = (key, target, more = {}) => JSON.stringify({ type: "custom", customType: "postbox-subscription", id: randomUUID(),
  data: { op: "add", sessionId: "session", key, target, since: 0, once: false, ...more } }) + "\n";
const had = (peer, more) => record(`auto-peer:${peer}`, { kind: "peer", peer }, { auto: true, ...more });

/** A hub that runs for a while, so it waits for no client from before its start. */
async function setup(t) {
  const hub = await startHub(t);
  // Until then, a session that names an old address must wait.
  const probe = await hub.peer("probe@desk", undefined, "team");
  await probe.disconnect();
  const claim = { name: "probe", machine: "desk", cwd: "/work", session: { session: "probe", window: "probe", last: ["probe@desk"] } };
  await until("the hub waits for no client from before its start", () => probe.register(claim).then(() => true, (err) => {
    if (err.status !== 503) throw err;
    return false;
  }), 60_000);
  return {
    hub,
    file(name, ...records) {
      const file = path.join(hub.dir, name);
      fs.writeFileSync(file, records.join(""));
      return file;
    },
    older: (address) => hub.peer(address, undefined, "team"),
    async reads(window, text) {
      await until(`the window reads "${text}"`, () => window.texts().some((said) => said.includes(text)));
    },
  };
}

test("an older address stays with its session", { concurrency: true }, async (all) => {
  const cases = [];
  /** Node 22 cancels a subtest that still runs when its parent ends. */
  const check = (name, run) => cases.push(all.test(name, run));
  for (const order of ["A first", "B first"]) check(`of two sessions with one address, ${order}`, async (t) => {
    const { hub, file, older, reads } = await setup(t);
    for (const address of [X, Y]) await (await older(address)).disconnect();
    await hub.owner.send({ to: X, text: "for B" });
    // A had X once. B had it until now.
    const [a, b] = [file("a.jsonl", had(X), had(Y)), file("b.jsonl", had(X))];
    const windows = [];
    const open = async (which) => windows[windows.push(await hub.window(which)) - 1];
    let ofB = order === "B first" ? await open(b) : null;
    const ofA = [await open(a), await open(a)];
    ofB ??= await open(b);
    assert.deepEqual([ofA[0].client.peer, ofB.client.peer], [Y, X]);
    assert.equal(new Set(windows.map(({ client }) => client.peer)).size, 3);
    await reads(ofB, "for B");
    assert.deepEqual(ofA.map((window) => window.texts()), [[], []]);
  });

  check("of a file and a copy of it", async (t) => {
    const { hub, file, older, reads } = await setup(t);
    const client = await older(X);
    const [original, copy] = [file("original.jsonl", had(X)), file("copy.jsonl", had(X))];
    const first = await hub.window(copy);
    await client.disconnect();
    await hub.owner.send({ to: X, text: "for the original" });
    await first.stop();
    const copies = [await hub.window(copy), await hub.window(copy)];
    assert.equal(copies[0].client.peer, first.client.peer);
    const window = await hub.window(original);
    assert.equal(window.client.peer, X);
    await reads(window, "for the original");
    assert.deepEqual(copies.map((other) => other.texts()), [[], []]);
  });

  // Such a file has nothing that tells a move from a copy.
  check("in a file that moved, with its questions, and a copy of it goes on with the questions too", async (t) => {
    const { hub, file, older, reads } = await setup(t);
    const publisher = await hub.session("publisher@desk", { principal: "team" });
    const page = await publisher.call("publish", { title: "Plan", fields: [{ label: "Go?", type: "confirm" }] });
    const { id, thread_id } = page.details.artifact;
    await publisher.stop();
    await (await older(X)).disconnect();
    // The records that such a client wrote for a session with one question.
    const entry = (data) => JSON.stringify({ type: "custom", customType: "postbox-subscription", data: { op: "add", sessionId: "session", ...data }, id: randomUUID() }) + "\n";
    const records = [
      entry({ key: `auto-peer:${X}`, target: { kind: "peer", peer: X, wake_agent: `team::${X}`, forum_listening: true }, since: 0, once: false, auto: true }),
      entry({ key: randomUUID(), target: { kind: "artifact", artifact_id: id, thread_id }, since: 0, once: false }),
      entry({ op: "cursor", cursor: "0", releasedAt: 1, releaseClock: "hub", peer: X }),
    ];
    const [original, copy] = [file("original.jsonl", ...records), file("copy.jsonl", ...records)];
    const moved = path.join(hub.dir, "moved.jsonl");
    fs.renameSync(original, moved);
    await hub.owner.send({ to: X, text: "for the session" });

    const window = await hub.window(moved);
    assert.equal(window.client.peer, X);
    await reads(window, "for the session");
    const other = await hub.window(copy);
    assert.notEqual(other.client.peer, X);
    const route = `/api/artifacts/${id}/answers`;
    const { server_rev: rev } = await hub.owner.httpJson("GET", route);
    await hub.owner.httpJson("POST", route, { expected_rev: rev, artifact_rev: 1, answers: { go: true }, feedback: "the answer" });
    for (const each of [window, other]) await reads(each, "the answer");
    assert.equal(other.texts().some((text) => text.includes("for the session")), false);
  });

  // This version ran, then the older one again, and now this one.
  check("with the watch that an older client saved after a window of this version", async (t) => {
    const { hub, file, older } = await setup(t);
    const publisher = await hub.session("publisher@desk", { principal: "team" });
    const page = await publisher.call("publish", { title: "Plan", fields: [{ label: "Go?", type: "confirm" }] });
    const { id, thread_id } = page.details.artifact;
    await publisher.stop();
    await older(X);
    const window = await hub.window(file("s.jsonl", had(X, { at: X }), had(X), record("old", { kind: "artifact", artifact_id: id, thread_id })));
    assert.notEqual(window.client.peer, X, "the older client has it");
    assert.deepEqual(window.watches().map(({ artifact_id }) => artifact_id), [id]);
  });
  await Promise.all(cases);
});
