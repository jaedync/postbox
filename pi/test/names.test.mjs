import test from "node:test";
import assert from "node:assert/strict";

import { editDistance, findSessions, nearNames, parseDestination, parseReference, sessionLine, toSession } from "../src/names.mjs";
import { PEERS, uuid } from "./helpers/memory_client.mjs";

const sessions = PEERS.map(toSession);
const find = (name, list = sessions) => findSessions(list, name).map((s) => s.handle);

test("the form of a text decides its kind, and a wrong form is an error", () => {
  const id = uuid(7);
  const kinds = [
    ["ask:build id", { kind: "Answer", id: "build id" }], [" ASK: mira@op ", { kind: "Answer", id: "mira@op" }], [`ask:${id}`, { kind: "Answer", id }],
    [id.toUpperCase(), { kind: "Reference", of: "Any", id }], [`take:${id}`, { kind: "Reference", of: "Any", id, take: true }],
    [`take: https://hub.example/#/thread/${id}`, { kind: "Reference", of: "Thread", id, take: true }],
    ["Mira@op", { kind: "Address", address: "Mira@op" }], [`${id}@op`, { kind: "Address", address: `${id}@op` }],
    ["#Infra", { kind: "Channel", name: "infra" }],
    [" mira ", { kind: "Name", name: "mira" }], ["@mira", { kind: "Name", name: "@mira" }], [`${id}x`, { kind: "Name", name: `${id}x` }],
    ["the owner", { kind: "Owner" }], ["None", { kind: "Nowhere" }],
  ];
  for (const [text, kind] of kinds) assert.deepEqual(parseDestination(text), kind, text);
  for (const text of ["ask:", "take:mira", "take:", "take:#infra", "https://hub.example/", `https://hub.example/a/${id}x`, "a b@op", "a@b@op", "mira@"]) {
    assert.throws(() => parseDestination(text), { code: "unknown_name" }, text);
  }
});

test("a session answers to its handle, short name and label, and to nothing near them", () => {
  for (const name of ["pi-infra-0002", "dev-2"]) assert.deepEqual(find(name), ["dev-2"], name);
  for (const name of ["DEV-2", "dev", "Pi-infra-0002", "pi-infra", "nobody", ""]) assert.ok(!find(name).includes("dev-2"), name);
  assert.deepEqual([find("mira"), find("Mira")], [["dev-2", "dev-5"], ["dev-2", "dev-5"]], "a label has no upper case");
  assert.deepEqual(find("otto"), ["dev-6"], "a session that ended can still get a message");
  const named = toSession({ address: "dev-2@mac", handle: "dev-9", label: "dev-2", status: "online" });
  assert.deepEqual(find("dev-2", [named, ...sessions]), ["dev-9", "dev-2"], "a name of two sessions is a name of none");
});

test("a running session wins over one that ended", () => {
  assert.deepEqual(find("dev"), ["dev-3", "dev-4"]);
  const ended = sessions.map((s) => (s.handle === "dev-4" ? { ...s, status: "offline" } : s));
  assert.deepEqual(find("dev", ended), ["dev-3"]);
});

test("each address of the hub is a session, also one that is longer than a name on the screen", () => {
  for (const address of [`mira@${"m".repeat(64)}`, `${"m".repeat(64)}@laptop`]) assert.equal(toSession({ address })?.address, address);
  assert.equal(toSession({ address: `mira@${"m".repeat(65)}` }), null);
});

test("a label that reads as the owner or the hub is no name", () => {
  const list = [...sessions, toSession({ address: "x@op", handle: "dev-9", label: "owner", status: "online" })];
  assert.deepEqual(find("owner", list), []);
  assert.equal(toSession({ address: "bad name\n@op" }), null);
  assert.equal(toSession(null), null);
});

test("near names: letters swapped, a part of the name, the same word, and nothing for noise", () => {
  const all = sessions.map((s) => ({ names: [s.name, s.handle, s.label], text: s.label }));
  assert.deepEqual(nearNames("mria", all), ["mira", "mira"]);
  assert.deepEqual(nearNames("ott", all), ["otto"]);
  assert.deepEqual(nearNames("mira-2@op", all).slice(0, 2), ["mira", "mira"]);
  assert.deepEqual(nearNames("zzzzqqqq", all), []);
  const channels = ["pi-extras", "postbox", "infra"].map((name) => ({ names: [name], text: name }));
  assert.equal(nearNames("#postbx", channels)[0], "postbox");
  assert.equal(nearNames("extras", channels)[0], "pi-extras");
  assert.equal(editDistance("mria", "mira"), 1);
  assert.equal(editDistance("", "abc"), 3);
});

test("one line tells a session apart", () => {
  assert.equal(sessionLine(sessions[1]), "pi-infra-0002@op (dev-2, mira, online, infra)", "its address reaches it, whatever else has its names");
  assert.equal(sessionLine(toSession({ name: "worker", machine: "desk", status: "idle" })), "worker@desk (online)");
});

test("a link names one thing in a form of the web app, or it is no link", () => {
  const [a, b] = [uuid(7), uuid(8)];
  for (const path of [`?artifact=${a}#/thread/${b}`, `a/${a}#/thread/${b}`, `a/${a}?artifact=${b}`, `?artifact=${a}&thread=${a}`, `?artifact=${a}&artifact=${b}`, `a/${a}?back=/a/${b}`,
    `#/thread/${a}/`, `#/thread/${a}x`, `#//thread/${a}`, `#/thread/${a}?artifact=${b}`, `?Artifact=${a}`, `x/${a}`, `a/${a}/a/${b}`, `a/${a}#${b}`, `a/${a}?rev=0`, `a/${a}?rev=two`]) {
    assert.equal(parseReference(`https://hub.example/${path}`), null, path);
    assert.throws(() => parseDestination(`https://hub.example/${path}`), /is not a link to one thread or one page\. Use the ID/, path);
  }
  assert.deepEqual(parseReference(`https://hub.example/?artifact=${a}#/artifact/${a}`), { kind: "Reference", of: "Page", id: a }, "the same page two times");
  assert.deepEqual(parseReference(`https://hub.example/a/${a}?rev=2#details`), { kind: "Reference", of: "Page", id: a, rev: 2 });
});

test("an ID or a link names a thread or a page, and other text does not", () => {
  const id = uuid(7);
  assert.deepEqual(parseReference(id), { kind: "Reference", of: "Any", id });
  // Each link that the web app and the hub make.
  for (const path of [`a/${id}`, `#/artifact/${id}`, `?artifact=${id}`]) assert.deepEqual(parseReference(`https://hub.example/${path}`), { kind: "Reference", of: "Page", id }, path);
  for (const path of [`#/thread/${id}`, `#/thread/${id}/post/${uuid(8)}`, `?thread=${id}`, `#/agents/thread:${id}`, `channels#/c/infra/t/${id}`, `channels#/you/t/${id}`]) {
    assert.deepEqual(parseReference(`https://hub.example/${path}`), { kind: "Reference", of: "Thread", id }, path);
  }
  assert.deepEqual(parseReference(`${id}?rev=3`), { kind: "Reference", of: "Any", id, rev: 3 });
  for (const text of ["mira", "#infra", `see ${id}`, "https://hub.example/", `x${id}`, `${id}x`, `${id}@op`, `https://hub.example/a/${id}-2`]) assert.equal(parseReference(text), null, text);
});
