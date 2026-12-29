import test from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";

const HOOK_SCRIPT = path.resolve(import.meta.dirname, "../hooks/session-hook.mjs");

/** Run the Stop hook against a stub hub whose inbox holds `threads`. */
async function runStopHook(t, threads) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "postbox-stop-hook-"));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const requests = [];
  const server = http.createServer((req, res) => {
    requests.push(req.url);
    res.setHeader("Content-Type", "application/json");
    res.end(JSON.stringify(req.url === "/healthz" ? { status: "ok" } : threads));
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  const url = `http://127.0.0.1:${server.address().port}`;
  const { stdout } = await promisify(execFile)(process.execPath, [HOOK_SCRIPT, "stop"], {
    env: { PATH: process.env.PATH, HOME: home, POSTBOX_URL: url, POSTBOX_TOKEN: "test-token" },
    timeout: 10_000,
  });
  assert.deepEqual(requests, ["/healthz", "/api/threads?phase=inbox"]);
  return { stdout, url };
}

test("Stop hook tells the user about inbox threads without making Claude continue", async (t) => {
  const { stdout, url } = await runStopHook(t, [{ id: "a" }, { id: "b" }]);
  // Any hookSpecificOutput.additionalContext or decision here starts another turn, which stops again.
  assert.deepEqual(JSON.parse(stdout), {
    systemMessage: `Postbox note: 2 thread(s) remain in the human inbox at ${url}.`,
  });
});

test("Stop hook prints nothing when the inbox is empty", async (t) => {
  const { stdout } = await runStopHook(t, []);
  assert.equal(stdout, "");
});
