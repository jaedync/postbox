import test from "node:test";
import assert from "node:assert/strict";

import { createDirectory, READY_MS, RETRY_MS, transitionEntry } from "../src/directory.mjs";

const tick = () => new Promise((r) => setImmediate(r));

test("transitionEntry: one closed lifecycle with stale reloads and failure back-off", () => {
  let e = transitionEntry(undefined, { type: "fetch" }, 0);
  assert.deepEqual(e, { phase: "Loading" });
  assert.equal(transitionEntry(e, { type: "fetch" }, 1), e, "no second fetch while loading");
  e = transitionEntry(e, { type: "loaded", value: 1 }, 2);
  assert.deepEqual(e, { phase: "Ready", value: 1, at: 2 });
  assert.equal(transitionEntry(e, { type: "fetch" }, 3), e);
  assert.deepEqual(transitionEntry(e, { type: "fetch" }, 2 + READY_MS), { phase: "Loading", value: 1 });
  const failed = transitionEntry({ phase: "Loading" }, { type: "failed", error: "503" }, 5);
  assert.deepEqual(failed, { phase: "Failed", at: 5, error: "503" });
  assert.equal(transitionEntry(failed, { type: "fetch" }, 6), failed);
  assert.equal(transitionEntry(failed, { type: "fetch" }, 5 + RETRY_MS).phase, "Loading");
  assert.equal(transitionEntry(e, { type: "loaded", value: 9 }, 7), e, "a late answer cannot replace a ready value");
});

test("a lookup miss fetches once, then rows see the value and a new version", async () => {
  const calls = [];
  const client = {
    baseUrl: "https://hub.example.org/",
    async getThread(id) {
      calls.push(["getThread", id]);
      return { id, title: "Parser\x1b[31m review", last_message_preview: "ready", record: { state: { phase: "inbox" } } };
    },
    async listThreadArtifacts(id) {
      calls.push(["list", id]);
      return [{ id: "a1", title: "Report", kind: "markdown", current_rev: 2, thread_id: id }];
    },
    async getArtifact(id) {
      calls.push(["getArtifact", id]);
      return { artifact: { id, title: "Report", kind: "markdown", current_rev: 2, thread_id: "t1" }, revision: { rev: 2, body_text: "# hi", payload: null } };
    },
  };
  const dir = createDirectory(client);
  assert.equal(dir.thread("t1"), undefined);
  assert.equal(dir.thread("t1"), undefined);
  assert.equal(dir.attachments("t1"), undefined);
  await tick();
  await tick();
  await tick();
  assert.equal(dir.thread("t1").title, "Parser review");
  // attachments() uses list metadata only and never downloads full artifact revisions.
  assert.deepEqual(dir.attachments("t1").map((a) => [a.id, a.kind, a.size]), [["a1", "markdown", undefined]]);
  assert.equal(calls.filter(([n]) => n === "getThread").length, 1);
  assert.equal(calls.filter(([n]) => n === "getArtifact").length, 0);
  assert.ok(dir.version >= 2);
  // Explicit artifact() fetch still works and enriches cached attachments without extra list fetches.
  assert.equal(dir.artifact("a1"), undefined);
  await tick();
  await tick();
  assert.equal(dir.artifact("a1").size, 4);
  assert.equal(dir.attachments("t1")[0].size, 4);
  dir.setSaved("a1", "/tmp/x/report-rev2.md");
  assert.equal(dir.attachments("t1")[0].savedPath, "/tmp/x/report-rev2.md");
  assert.equal(dir.webUrl("/a/a1"), "https://hub.example.org/a/a1");
});

test("a client without read methods never fetches, and a failure is not thrown", async () => {
  const dir = createDirectory({});
  assert.equal(dir.thread("t"), undefined);
  assert.equal(dir.webUrl("/a/x"), null);
  const failing = createDirectory({ async getThread() { throw new Error("down"); } });
  assert.equal(failing.thread("t"), undefined);
  await tick();
  await tick();
  assert.equal(failing.thread("t"), undefined);
});
