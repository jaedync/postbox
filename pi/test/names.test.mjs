import test from "node:test";
import assert from "node:assert/strict";

import { editDistance, findSession, nearNames, parseReference, sessionLine, toSession } from "../src/names.mjs";
import { PEERS, uuid } from "./helpers/memory_client.mjs";

const sessions = PEERS.map(toSession);
const me = { address: "pi-dev-0001@op", handle: "dev-1" };
const find = (name, list = sessions) => {
  const found = findSession(list, name, me);
  return found.kind === "Found" ? found.session.handle : found.kind === "Several" ? found.sessions.map((s) => s.handle) : found.kind;
};

test("a session answers to its address, short name, handle and label, with or without @", () => {
  for (const name of ["pi-infra-0002@op", "pi-infra-0002", "dev-2", "@dev-2", "DEV-2", " dev-2 "]) assert.equal(find(name), "dev-2", name);
  assert.equal(find("otto"), "dev-6", "a session that ended can still get a message");
  assert.equal(find("nobody"), "Unknown");
  assert.equal(find(""), "Unknown");
});

test("a part of the machine name is enough, and tells two equal labels apart", () => {
  assert.deepEqual(find("mira"), ["dev-2", "dev-5"]);
  assert.equal(find("mira@op"), "dev-2");
  assert.equal(find("mira@mac"), "dev-5");
  assert.equal(find("dev-5@mac"), "dev-5");
  assert.equal(find("mira@ship"), "Unknown");
});

test("a running session wins over one that ended, and this session is never the target", () => {
  assert.deepEqual(find("dev"), ["dev-3", "dev-4"]);
  const ended = sessions.map((s) => (s.handle === "dev-4" ? { ...s, status: "offline" } : s));
  assert.equal(find("dev", ended), "dev-3");
  assert.equal(find("dev-1"), "Yourself");
  assert.equal(find("me"), "Yourself");
  assert.equal(find("pi-dev-0001@op"), "Yourself");
});

test("a label that reads as the owner or the hub is no name", () => {
  const list = [...sessions, toSession({ address: "x@op", handle: "dev-9", label: "owner", status: "online" })];
  assert.equal(find("owner", list), "Unknown");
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
  assert.equal(sessionLine(sessions[1]), "dev-2 (mira, online, infra, op)");
  assert.equal(sessionLine(toSession({ name: "worker", machine: "desk", status: "idle" })), "worker@desk (online, desk)");
});

test("an ID or a link names a thread or a page, and other text does not", () => {
  const id = uuid(7);
  assert.deepEqual(parseReference(id), { kind: "Any", id });
  assert.deepEqual(parseReference(`https://hub.example/a/${id}`), { kind: "Page", id });
  assert.deepEqual(parseReference(`https://hub.example/#/thread/${id}/post/${uuid(8)}`), { kind: "Thread", id });
  assert.deepEqual(parseReference(`${id}?rev=3`), { kind: "Any", id, rev: 3 });
  for (const text of ["mira", "#infra", `see ${id}`, "https://hub.example/", `x${id}`]) assert.equal(parseReference(text), null, text);
});
