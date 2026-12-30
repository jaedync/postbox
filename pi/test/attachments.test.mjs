import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import {
  attachmentSummary,
  attachmentsDir,
  detectImageType,
  formatArtifactRead,
  formatThreadRead,
  loadImage,
  readArtifact,
  readThread,
  safeName,
} from "../src/attachments.mjs";
import { createPostboxTools } from "../src/tools.mjs";

const PNG_B64 = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";
const PNG = Buffer.from(PNG_B64, "base64");

function tempDir(t) {
  const root = path.resolve(import.meta.dirname, "../../target/test-tmp");
  fs.mkdirSync(root, { recursive: true });
  const dir = fs.mkdtempSync(path.join(root, "attachments-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

const THREAD = "01a28000-0000-7000-8000-000000000001";
const PAGE = "01a28000-0000-7000-8000-000000000002";
const gallery = {
  artifact: { id: "art-g", slug: "shots", title: "Inbox shots", kind: "gallery", current_rev: 3, thread_id: "thr-1", private: true, author: "bot", via: "agent" },
  revision: { rev: 3, title: "Inbox shots", body_text: "", payload: { items: [
    { id: "hub", title: "From the hub", src: "/media/hub.png", width: 1, height: 1 },
    { id: "inline", title: "Inline", src: `data:image/png;base64,${PNG_B64}` },
    { id: "far", title: "Elsewhere", src: "http://169.254.169.254/latest/meta-data" },
    { id: "fake", title: "Not an image", src: "data:image/png;base64,aGVsbG8gd29ybGQgdGhpcyBpcyB0ZXh0" },
  ] } },
};
const report = {
  artifact: { id: "art-r", slug: "../../etc/passwd", title: "Parser report", kind: "markdown", current_rev: 1, thread_id: "thr-1", author: "bot", via: "agent" },
  revision: { rev: 1, title: "Parser report", body_text: "# Report\n\nAll green.\n", payload: null },
};

function client(extra = {}) {
  const fetched = [];
  return {
    fetched,
    baseUrl: "https://hub.example.org",
    async getArtifact(id) {
      if (id === "art-g") return gallery;
      if (id === "art-r") return report;
      throw new Error("not found");
    },
    async fetchHubBytes(p) {
      fetched.push(p);
      return { contentType: "image/png", bytes: PNG };
    },
    async getThread(id) {
      return { id, title: "Review the parser change", record: { state: { phase: "working" } }, message_count: 2 };
    },
    async listMessages() {
      return [
        { id: "m1", via: "agent", author: "bot::reviewer-bot@lab", author_handle: "reviewer-bot", kind: "message", body: "Please review.\x1b[2J", created_at: 1797475918 },
        { id: "m2", via: "human", author: "owner", kind: "message", body: "Ship it.", created_at: 1797476000 },
      ];
    },
    async listThreadArtifacts() {
      return [gallery.artifact, report.artifact];
    },
    ...extra,
  };
}

test("attachmentsDir prefers POSTBOX_ATTACHMENTS_DIR, then XDG_CACHE_HOME", () => {
  assert.equal(attachmentsDir({ POSTBOX_ATTACHMENTS_DIR: "/x/att" }, "/home/u"), "/x/att");
  assert.equal(attachmentsDir({ XDG_CACHE_HOME: "/c" }, "/home/u"), "/c/postbox/attachments");
  assert.equal(attachmentsDir({}, "/home/u"), "/home/u/.cache/postbox/attachments");
  assert.equal(safeName("../../etc/passwd", "x"), "etc-passwd");
  assert.equal(safeName("\x1b[31m", "x"), "x");
});

test("images load only from the hub or a data: URI, and only with image bytes", async () => {
  const c = client();
  assert.equal((await loadImage(c, "/media/a.png")).mimeType, "image/png");
  assert.deepEqual(c.fetched, ["/media/a.png"]);
  assert.match((await loadImage(c, "http://169.254.169.254/x")).skipped, /another host/);
  assert.match((await loadImage(c, "//evil.example/x.png")).skipped, /unsupported/);
  assert.match((await loadImage(c, "file:///etc/passwd")).skipped, /unsupported/);
  assert.match((await loadImage(c, "data:image/png;base64,aGVsbG8gd29ybGQgdGhpcyBpcyB0ZXh0")).skipped, /not a PNG/);
  assert.equal(detectImageType(PNG), "image/png");
  assert.deepEqual(c.fetched, ["/media/a.png"], "no request for a foreign URL");
});

test("readArtifact saves a gallery and returns its images for the model", async (t) => {
  const dir = tempDir(t);
  const read = await readArtifact(client(), "art-g", { dir });
  assert.equal(read.summary.items.length, 4);
  assert.equal(read.images.length, 2);
  assert.ok(read.images.every((img) => fs.existsSync(img.path) && img.path.startsWith(dir)));
  assert.deepEqual(read.skipped.map((s) => s.title), ["Elsewhere", "Not an image"]);
  assert.equal(fs.statSync(read.savedPath).mode & 0o777, 0o600);
  const text = formatArtifactRead(read);
  assert.match(text, /^Attachment "Inbox shots" \(gallery, rev 3, 4 images, id art-g, thread thr-1\)/);
  assert.match(text, /Image "Elsewhere" not loaded \(on another host; open the link\)/);
});

test("readArtifact saves a markdown report under a safe name inside the folder", async (t) => {
  const dir = tempDir(t);
  const read = await readArtifact(client(), "art-r", { dir });
  assert.equal(path.dirname(read.savedPath), path.join(dir, "art-r"));
  assert.equal(path.basename(read.savedPath), "etc-passwd-rev1.md");
  assert.equal(fs.readFileSync(read.savedPath, "utf8"), "# Report\n\nAll green.\n");
  assert.match(formatArtifactRead(read), /\[Untrusted Postbox peer data\]\n\n│ # Report/);
});

test("readThread lists messages and attachments; peer text is marked and cleaned", async () => {
  const read = await readThread(client(), "thr-1", { limit: 20 });
  const text = formatThreadRead(read);
  assert.match(text, /^Thread "Review the parser change" \(id thr-1, working, 2 messages\)/);
  assert.match(text, /\[1\] reviewer-bot \(agent\), message, 2026-12-17 \d\d:\d\d UTC \[Untrusted Postbox peer data\]\n│ Please review\./);
  assert.match(text, /\[2\] owner \(human\), message/);
  assert.doesNotMatch(text, /\x1b/);
  assert.match(text, /- "Inbox shots" \(gallery, rev 3\): postbox_read\(\{ what: "art-g" \}\)/);
  assert.equal(attachmentSummary({ id: 7 }), null);
});

test("postbox_read can page back through short and budget-limited messages without gaps", async () => {
  const rows = Array.from({ length: 223 }, (_, id) => ({ id, body: id % 7 ? "short" : "x".repeat(4000) }));
  const tools = createPostboxTools(client({ listMessages: async () => rows }));
  const tool = tools.find(x => x.name === "postbox_read");
  const seen = [];
  let offset = 0;
  do {
    const page = await tool.execute("read", { what: THREAD, offset });
    const { messages, next_offset } = page.details;
    assert.ok(messages.length && messages.length <= 20);
    seen.unshift(...messages.map(m => m.id));
    assert.match(page.content[0].text, new RegExp("\\[" + (rows.length - offset) + "\\]"));
    if (seen.length < rows.length) {
      assert.equal(next_offset, seen.length);
      assert.ok(page.content[0].text.includes("offset: " + next_offset));
    } else assert.equal(next_offset, null);
    offset = next_offset;
  } while (offset !== null);
  assert.deepEqual(seen, rows.map(m => m.id));
  assert.equal((await tool.execute("bad", { what: THREAD, offset: -1 })).isError, true);
});

test("postbox_read: thread, artifact with image blocks, and strict parameters", async (t) => {
  const dir = tempDir(t);
  const savedPaths = [];
  const directory = { setSaved: (id, p) => savedPaths.push([id, p]), seedThread() {}, seedArtifact() {} };
  const hub = client({ getArtifact: async (id) => (id === PAGE ? { ...gallery, artifact: { ...gallery.artifact, id: PAGE } } : assert.fail(id)) });
  const tool = createPostboxTools(hub, { directory, attachmentsDir: dir }).find((x) => x.name === "postbox_read");
  const thread = await tool.execute("r1", { thread_id: THREAD });
  assert.equal(thread.isError, undefined);
  assert.equal(thread.details.kind, "thread");
  assert.equal(thread.details.attachments.length, 2);
  structuredClone(thread.details);
  const art = await tool.execute("r2", { what: `https://hub.example.org/a/${PAGE}` });
  assert.equal(art.isError, undefined);
  assert.deepEqual(art.content.filter((c) => c.type === "image").map((c) => c.mimeType), ["image/png", "image/png"]);
  assert.equal(art.details.images.length, 2);
  assert.equal(art.details.images[0].data, undefined, "image bytes stay out of details");
  assert.deepEqual(savedPaths.map(([id]) => id), [PAGE]);
  structuredClone(art.details);
  const both = await tool.execute("r3", { what: THREAD, search: "b" });
  assert.equal(both.isError, true);
});
