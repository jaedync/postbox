import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { createReader, searchTerms } from "../src/reader.mjs";
import { memoryClient } from "./helpers/memory_client.mjs";

function setup() {
  const client = memoryClient();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "postbox-reader-"));
  const reader = createReader(client, { attachmentsDir: dir });
  return { client, dir, read: async (input) => (await reader.read({ offset: 0, ...input })).content[0].text };
}

test("without arguments: who I am, who is here, the channels and the threads for an agent", async () => {
  const { client, read } = setup();
  client.addThread({ title: "Renew the certificate" });
  client.addThread({ title: "For the owner", record: { state: { phase: "inbox" } } });
  const text = await read({});
  assert.match(text, /^You are dev-1 on https:\/\/hub\.example\.\nSessions \(4\):\n- pi-infra-0002@op \(dev-2, mira, online, infra\)/);
  assert.doesNotMatch(text, /otto|- dev-1|For the owner/);
  assert.match(text, /Channels: #general #infra #postbox\nThreads that wait for an agent \(1\):\n- "Renew the certificate" \(waiting agent/);
});

test("a thread by title, with the calls for its page and its older messages", async () => {
  const { client, read } = setup();
  const messages = Array.from({ length: 25 }, (_, i) => ({ id: `p${i}`, via: "agent", author_handle: "dev-2", kind: "message", body: `Note ${i + 1}` }));
  const thread = client.addThread({ title: "Release 1.4", messages });
  const { artifact } = await client.publishArtifact({ title: "Plan", kind: "markdown", body: "x", threadId: thread.id });
  const text = await read({ what: "release 1.4" });
  assert.match(text, /Note 25/);
  assert.doesNotMatch(text, /Note 5\b/);
  assert.ok(text.includes(`postbox_read({ what: "${thread.id}", offset: 20 })`), text);
  assert.ok(text.includes(`postbox_read({ what: "${artifact.id}" })`), text);
  assert.match(await read({ what: thread.id, offset: 20 }), /Note 5\b/);
});

test("a page by its link, saved to a file, with the call for the revision before it", async (t) => {
  const { client, dir, read } = setup();
  t.after(() => fs.rmSync(dir, { recursive: true }));
  const { artifact } = await client.publishArtifact({ title: "Plan", kind: "markdown", body: "one" });
  await client.publishArtifact({ title: "Plan", kind: "markdown", body: "two", artifactId: artifact.id });
  const text = await read({ what: `https://hub.example/a/${artifact.id}` });
  assert.match(text, /│ two/);
  assert.ok(text.includes(`postbox_read({ what: "${artifact.id}?rev=1" })`), text);
});

test("a channel lists its threads, and a wrong name gives the near ones", async () => {
  const { client, read } = setup();
  const thread = client.addThread({ title: "Renew the certificate" });
  client.addThread({ title: "Elsewhere" });
  client.placements[thread.id] = "infra";
  assert.match(await read({ what: "#infra" }), /^#infra: 1 threads, newest first\n- "Renew the certificate" .*: 01a28000/);
  assert.match(await read({ what: "#general" }), /Elsewhere/);
  await assert.rejects(read({ what: "Renew the certificat" }), /Names near it: 01a28000\S+ \(the thread "Renew the certificate"\)/);
  assert.match(await read({ what: "dev-2" }), /^pi-infra-0002@op \(dev-2, mira.* is a session\. Write to it with message\(\{ to: "pi-infra-0002@op", text \}\)/);
  await assert.rejects(read({ what: "ask:7" }), /"ask:7" is nothing to read\./);
});

test("search takes the words of a person, and falls back to some of them", async () => {
  const { client, read } = setup();
  client.addThread({ title: "three-tools design" });
  assert.deepEqual(searchTerms("what's three-tools OR x* \"a b\" AND"), ['"what\'s"', '"three-tools"', "OR", "x*", '"a b"', '"AND"']);
  assert.match(await read({ search: "three-tools" }), /^1 found\..*\n- "three-tools design" \(thread /);
  assert.match(await read({ search: "three-tools zebra" }), /^Nothing has all the words\. These have some of them:\n- "three-tools design"/);
  assert.match(await read({ search: "zebra" }), /^Nothing has the words zebra\.$/);
});
