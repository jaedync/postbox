import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";

import { PostboxClient } from "../src/client.mjs";
import { draftPaths, publishPaths, references } from "../src/publish_files.mjs";
import { createPostboxTools, validateToolParams } from "../src/tools.mjs";

function folder(t, files) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "postbox-publish-")));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  for (const [name, content] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(dir, name)), { recursive: true });
    fs.writeFileSync(path.join(dir, name), content);
  }
  return dir;
}

const SITE = {
  "site/page.html": `<title>Tide &amp; moon</title><!-- <img src=old.png> -->
<link rel=stylesheet href=css/a.css><img srcset="i1.png 1x, i%202.png 2x" src=gone.png>
<script type=module>import "./app.js"; load('m.glb'); const s = '<img src="' + 1 + '">';</script>
<img src=../secret.txt><div style="background:url('bg.webp')"></div>`,
  "site/css/a.css": "@import 'b.css'; @font-face { src: url(\"../f.woff2\") }",
  "site/css/b.css": "",
  "site/f.woff2": "font",
  "site/i1.png": "1",
  "site/i 2.png": "2",
  "site/bg.webp": "3",
  "site/app.js": "import x from './lib/x.js'; fetch('data/d.json')",
  "site/lib/x.js": "new URL('w.wasm', import.meta.url)",
  "site/lib/w.wasm": "w",
  "site/data/d.json": "{}",
  "site/m.glb": "glTF",
  "site/unused.txt": "u",
  "secret.txt": "s",
};

test("a page takes the local files that it uses and names the missing ones", async (t) => {
  const dir = folder(t, SITE);
  fs.symlinkSync(path.join(dir, "secret.txt"), path.join(dir, "site/leak.png"));
  fs.appendFileSync(path.join(dir, "site/page.html"), "<img src=leak.png>");
  const draft = await draftPaths(["site/page.html"], { cwd: dir });
  assert.equal(draft.kind, "html");
  assert.equal(draft.title, "Tide & moon");
  assert.deepEqual([...draft.files.keys()].sort(), [
    "app.js", "bg.webp", "css/a.css", "css/b.css", "data/d.json", "f.woff2", "i 2.png", "i1.png", "lib/w.wasm", "lib/x.js", "m.glb",
  ]);
  assert.deepEqual(draft.warnings, [
    "page.html:2: gone.png does not exist",
    "page.html:4: ../secret.txt is outside the folder of the page and was not published",
    "page.html:4: leak.png is outside the folder of the page and was not published",
  ]);
});

test("references ignore remote targets, comments and code blocks", () => {
  const targets = (name, text) => references(name, text).map((r) => [r.target, r.line]);
  assert.deepEqual(targets("a.html", '<a href="https://x.y/z">a</a><a href="#t">b</a><a href="mailto:a@b.c">c</a><a href="/r">d</a><img src="data:x">'), []);
  assert.deepEqual(targets("a.md", '![a](x.png)\n```\n![no](n.png)\n```\n[d](d.csv "t")'), [["x.png", 1], ["d.csv", 5]]);
  assert.deepEqual(targets("a.gltf", '{"buffers":[{"uri":"m.bin"},{"uri":"data:x"}]}'), [["m.bin", 1]]);
});

test("folders, lists and single files select their kind and title", async (t) => {
  const dir = folder(t, {
    "w/index.html": "<title>Site</title>", "w/.git/HEAD": "x", "w/.env": "K=1", "w/node_modules/a.js": "x", "w/n/a.txt": "x",
    "p.diff": "--- a\n+++ b\n", "f.json": '{"fields":[]}', "d.json": "[1]", "n.md": "```\n# no\n```\n# The plan\n", "a.png": "x", "zero": "",
  });
  const draft = (paths, options) => draftPaths([paths].flat(), { cwd: dir, ...options });
  const site = await draft("w");
  assert.deepEqual([site.kind, site.title, [...site.files.keys()].sort()], ["files", "Site", ["index.html", "n/a.txt"]]);
  assert.match(site.warnings[0], /\.env: it can hold secrets/);
  for (const [file, kind, title] of [["p.diff", "diff", "p"], ["f.json", "form", "f"], ["d.json", "files", "d"], ["n.md", "markdown", "The plan"], ["a.png", "files", "a"]]) {
    const made = await draft(file);
    assert.deepEqual([made.kind, made.title], [kind, title], file);
  }
  assert.equal((await draft(["a.png", "p.diff"])).title, "a.png and 1 more");
  await assert.rejects(draft("zero"), /is empty/);
  await assert.rejects(draft("none"), /cannot read .*none: ENOENT/);
  await assert.rejects(draft("w", { kind: "diff" }), /takes one file/);
});

test("the tool accepts a path without a title and refuses a path with content", () => {
  const check = (params) => validateToolParams("postbox_publish", params);
  assert.deepEqual(check({ path: "a.png" }).paths, ["a.png"]);
  assert.equal(check({ path: ["a", "b"] }).kind, undefined);
  assert.throws(() => check({ path: "a", content: "x" }), /not both/);
  for (const path of ["", [], [1]]) assert.throws(() => check({ path }), /"path"/);
});

/** Hub that stores parts in memory. It cuts each third connection and loses each third answer. */
async function flakyHub(t) {
  const blobs = new Map();
  let puts = 0;
  let published = null;
  const server = http.createServer(async (req, res) => {
    const chunks = [];
    try {
      for await (const chunk of req) chunks.push(chunk);
    } catch {
      return;
    }
    const body = Buffer.concat(chunks);
    const url = new URL(req.url, "http://hub");
    const answer = (status, json) => res.writeHead(status).end(JSON.stringify(json));
    if (url.pathname === "/api/blobs/check") return answer(200, { missing: JSON.parse(body).sha256 });
    if (url.pathname === "/api/artifacts") {
      published = JSON.parse(body);
      return answer(200, { artifact: { id: "A", kind: published.kind, current_rev: 1 }, warnings: [] });
    }
    const sha256 = url.pathname.split("/").pop();
    const stored = blobs.get(sha256) ?? Buffer.alloc(0);
    if (req.method === "GET") return answer(200, { offset: stored.length, complete: false });
    assert.ok(body.length <= 16 * 1024 * 1024, "one part is at most 16 MiB");
    const turn = puts++ % 3;
    if (turn === 0) return req.socket.destroy();
    if (Number(url.searchParams.get("offset")) !== stored.length) return answer(409, { code: "offset_mismatch", offset: stored.length });
    const next = Buffer.concat([stored, body]);
    blobs.set(sha256, next);
    if (turn === 1) return answer(502, "lost");
    return answer(200, { offset: next.length, complete: next.length === Number(url.searchParams.get("size")) });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => server.close());
  return { url: `http://127.0.0.1:${server.address().port}`, blobs, request: () => published };
}

test("an upload continues after cut connections and lost answers", async (t) => {
  const hub = await flakyHub(t);
  const bytes = crypto.randomBytes(17 * 1024 * 1024 + 5);
  const dir = folder(t, { "clip.bin": bytes });
  const { result } = await publishPaths({ paths: ["clip.bin"], cwd: dir, baseUrl: hub.url, headers: {}, fields: { private: true } });
  assert.equal(result.artifact.id, "A");
  const sha256 = crypto.createHash("sha256").update(bytes).digest("hex");
  assert.deepEqual(hub.request().files, [{ path: "clip.bin", sha256 }]);
  assert.ok(hub.blobs.get(sha256).equals(bytes));
});

test("the tool and the CLI publish the same artifact on a real hub", async (t) => {
  const target = process.env.CARGO_TARGET_DIR || path.resolve(import.meta.dirname, "../../target");
  const bin = process.env.POSTBOX_BIN || path.join(target, "debug", "postbox");
  if (!fs.existsSync(bin)) return t.skip(`no postbox binary at ${bin}`);
  const dir = folder(t, SITE);
  const data = folder(t, {});
  const baseEnv = { PATH: "", HOME: data };
  const token = JSON.parse(
    execFileSync(bin, ["--data-dir", data, "token", "bootstrap", "--force"], {
      cwd: dir,
      env: baseEnv,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    }),
  ).token;

  let addr = null;
  let daemon = null;
  let client = null;
  let lastHealthErr = null;
  for (let attempt = 0; attempt < 5 && !addr; attempt += 1) {
    const server = http.createServer().listen(0, "127.0.0.1");
    await new Promise((resolve) => server.once("listening", resolve));
    const candidateAddr = `127.0.0.1:${server.address().port}`;
    await new Promise((resolve) => server.close(resolve));
    const proc = spawn(bin, ["--data-dir", data, "serve", "--local", "--addr", candidateAddr], {
      env: { ...baseEnv, POSTBOX_SERVER: `http://${candidateAddr}` },
      stdio: ["ignore", "ignore", "pipe"],
    });
    let procStderr = "";
    proc.stderr.on("data", (chunk) => {
      procStderr += chunk.toString();
    });
    const candidateClient = new PostboxClient({ baseUrl: `http://${candidateAddr}`, token, transport: "http" });
    let healthy = false;
    for (let i = 0; i < 100 && !healthy; i += 1) {
      if (proc.exitCode !== null) {
        lastHealthErr = new Error(`daemon exited early with code ${proc.exitCode}: ${procStderr.trim()}`);
        break;
      }
      try {
        await candidateClient.healthz();
        healthy = true;
      } catch (err) {
        lastHealthErr = err;
        await new Promise((r) => setTimeout(r, 50));
      }
    }
    if (healthy) {
      addr = candidateAddr;
      daemon = proc;
      client = candidateClient;
      break;
    }
    candidateClient.close?.();
    if (proc.exitCode === null) proc.kill();
  }
  t.after(() => daemon?.kill());
  t.after(() => client?.close?.());
  assert.ok(addr && client, `daemon did not become healthy: ${lastHealthErr?.message ?? "timeout"}`);
  const env = { ...baseEnv, POSTBOX_SERVER: `http://${addr}` };
  const cli = (...args) => execFileSync(bin, ["--data-dir", data, ...args], { cwd: dir, env, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });

  const tool = createPostboxTools(client).find((item) => item.name === "postbox_publish");
  const made = await tool.execute("1", { path: "site/page.html" }, undefined, undefined, { cwd: dir });
  assert.equal(made.isError, undefined, made.content[0].text);
  const id = made.details.artifact.id;
  assert.match(made.content[0].text, new RegExp(`^Published html artifact ${id} \\(rev 1\\): http://${addr}/a/${id}\nwarning: page.html:2: gone.png does not exist\n`));
  const facts = ({ artifact, view }) => [artifact.kind, artifact.title, view.entry, view.files.map((f) => [f.path, f.sha256, f.mime])];
  env.POSTBOX_TOKEN = token;
  assert.deepEqual(facts(JSON.parse(cli("publish", "site/page.html", "--json"))), facts(made.details));
  const both = await tool.execute("2", { path: "site", artifact_id: id }, undefined, undefined, { cwd: dir });
  assert.deepEqual([both.details.artifact.id, both.details.artifact.current_rev], [id, 2]);
  assert.deepEqual(facts(JSON.parse(cli("publish", "site", "--json"))), facts(both.details));
});

test("L3: swapping a file with a symlink or new inode before upload fails closed without leaking outside bytes", async (t) => {
  if (process.platform === "win32") return t.skip("Unix symlink TOCTOU test");

  const dir = folder(t, {
    "site/data.bin": "safe-public-bytes",
    "outside/secret.txt": "TOP_SECRET_OUTSIDE",
  });
  const targetFile = path.join(dir, "site/data.bin");
  const secretFile = path.join(dir, "outside/secret.txt");

  let onCheck = () => {};
  const putPayloads = [];
  const server = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = Buffer.concat(chunks);
    const url = new URL(req.url, "http://hub");
    if (url.pathname === "/api/blobs/check") {
      onCheck();
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ missing: JSON.parse(body).sha256 }));
      return;
    }
    if (req.method === "PUT") {
      putPayloads.push(body.toString("utf8"));
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ offset: body.length, complete: true }));
      return;
    }
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ artifact: { id: "A", kind: "files", current_rev: 1 }, warnings: [] }));
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => server.close());
  const baseUrl = `http://127.0.0.1:${server.address().port}`;

  // 1. Swap file with symlink to outside secret right between hashFile and PUT upload.
  onCheck = () => {
    fs.unlinkSync(targetFile);
    fs.symlinkSync(secretFile, targetFile);
  };
  await assert.rejects(
    publishPaths({ paths: ["site"], cwd: dir, baseUrl, headers: {}, check: false }),
    (err) => err?.name === "PublishError" && /cannot read|ELOOP|symbolic link/i.test(err.message),
  );
  assert.equal(putPayloads.length, 0, `symlink target bytes must never be uploaded: ${JSON.stringify(putPayloads)}`);

  // 2. Restore regular file, then swap with a different regular file (new inode) right before PUT.
  fs.unlinkSync(targetFile);
  fs.writeFileSync(targetFile, "safe-public-bytes");
  const replacement = path.join(dir, "site/.swap.tmp");
  onCheck = () => {
    fs.writeFileSync(replacement, "DIFFERENT-REGULAR");
    fs.renameSync(replacement, targetFile);
  };
  await assert.rejects(
    publishPaths({ paths: ["site"], cwd: dir, baseUrl, headers: {}, check: false }),
    (err) => err?.name === "PublishError" && /changed during the upload/i.test(err.message),
  );
  assert.equal(putPayloads.length, 0, `swapped regular file bytes must never be uploaded: ${JSON.stringify(putPayloads)}`);
});
