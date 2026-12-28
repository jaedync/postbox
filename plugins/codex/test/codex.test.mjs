import test from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";

const REPO_ROOT = path.resolve(import.meta.dirname, "../../..");
const CODEX_SERVER_SCRIPT = path.resolve(import.meta.dirname, "../mcp/server.mjs");
const INSTALL_SCRIPT = path.resolve(import.meta.dirname, "../install.sh");

function resolvePostboxBin() {
  if (process.env.POSTBOX_BIN && fs.existsSync(process.env.POSTBOX_BIN)) {
    return process.env.POSTBOX_BIN;
  }
  const repoRoot = path.resolve(import.meta.dirname, "../../..");
  const targetDirs = process.env.CARGO_TARGET_DIR
    ? [process.env.CARGO_TARGET_DIR]
    : [path.resolve(repoRoot, "../.shared-target"), path.join(repoRoot, "target")];
  const candidates = targetDirs.map((dir) => path.join(dir, "debug", "postbox"));
  const found = candidates.find((candidate) => fs.existsSync(candidate));
  if (found) return found;
  throw new Error(
    `Compiled postbox binary not found. Set POSTBOX_BIN or build into ${candidates.join(" or ")}.`,
  );
}

function getFreePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.on("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const addr = srv.address();
      const port = typeof addr === "object" && addr ? addr.port : 0;
      srv.close(() => resolve(port));
    });
  });
}

class StdioMcpClient {
  #proc;
  #pending = new Map();
  #nextId = 1;
  #buffer = "";
  #stderr = "";

  constructor(scriptPath, env) {
    this.#proc = spawn(process.execPath, [scriptPath], {
      env,
      stdio: ["pipe", "pipe", "pipe"],
    });
    this.#proc.stdout.setEncoding("utf8");
    this.#proc.stderr.setEncoding("utf8");
    this.#proc.stderr.on("data", (chunk) => {
      this.#stderr += chunk;
    });
    this.#proc.stdout.on("data", (chunk) => {
      this.#buffer += chunk;
      let nl = this.#buffer.indexOf("\n");
      while (nl !== -1) {
        const line = this.#buffer.slice(0, nl).trim();
        this.#buffer = this.#buffer.slice(nl + 1);
        if (line.length > 0) {
          const msg = JSON.parse(line);
          if (msg.id !== undefined && this.#pending.has(msg.id)) {
            const { resolve, timer } = this.#pending.get(msg.id);
            clearTimeout(timer);
            this.#pending.delete(msg.id);
            resolve(msg);
          }
        }
        nl = this.#buffer.indexOf("\n");
      }
    });
    this.#proc.on("exit", (code, signal) => {
      for (const [id, entry] of this.#pending.entries()) {
        clearTimeout(entry.timer);
        entry.reject(
          new Error(
            `Codex MCP server exited (code=${code}, signal=${signal}) awaiting id=${id}\nstderr:\n${this.#stderr}`,
          ),
        );
      }
      this.#pending.clear();
    });
  }

  request(method, params = {}, timeoutMs = 15_000) {
    const id = this.#nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.#pending.delete(id);
        reject(new Error(`MCP request ${method} timed out\nstderr:\n${this.#stderr}`));
      }, timeoutMs);
      this.#pending.set(id, { resolve, reject, timer });
      this.#proc.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`, "utf8");
    });
  }

  notify(method, params = {}) {
    this.#proc.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", method, params })}\n`, "utf8");
  }

  async close() {
    if (this.#proc.exitCode !== null) return;
    this.#proc.stdin.end();
    await new Promise((resolve) => {
      const timer = setTimeout(() => {
        this.#proc.kill("SIGKILL");
        resolve();
      }, 3000);
      this.#proc.once("exit", () => {
        clearTimeout(timer);
        resolve();
      });
    });
  }
}

test("Codex plugin MCP files stay byte-identical to Claude Code and Antigravity plugins", () => {
  const files = ["mcp/server.mjs", "mcp/daemon.mjs", "mcp/publish_files.mjs"];
  for (const rel of files) {
    const claude = fs.readFileSync(path.join(REPO_ROOT, "plugins/claude-code", rel));
    const agy = fs.readFileSync(path.join(REPO_ROOT, "plugins/antigravity", rel));
    const codex = fs.readFileSync(path.join(REPO_ROOT, "plugins/codex", rel));
    assert.equal(Buffer.compare(claude, codex), 0, `plugins/codex/${rel} differs from claude-code`);
    assert.equal(Buffer.compare(claude, agy), 0, `plugins/antigravity/${rel} differs from claude-code`);
  }
});

test("Codex MCP stdio handshake with codex-cli and CODEX_MODEL=gpt-5.4 broadcasts model and harness to live postbox hub", async (t) => {
  const binPath = resolvePostboxBin();
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "postbox-codex-live-"));
  const dataDir = path.join(root, "data");
  fs.mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  const port = await getFreePort();
  const addr = `127.0.0.1:${port}`;
  const serverUrl = `http://${addr}`;

  const boot = spawnSync(
    binPath,
    ["--data-dir", dataDir, "token", "bootstrap", "--principal", "owner", "--label", "codex-test"],
    { encoding: "utf8" },
  );
  assert.equal(boot.status, 0, boot.stderr);
  const ownerToken = JSON.parse(boot.stdout).token;

  const daemon = spawn(binPath, ["serve", "--mode", "hub", "--addr", addr, "--data-dir", dataDir], {
    stdio: "ignore",
  });
  t.after(() => {
    daemon.kill("SIGTERM");
    fs.rmSync(root, { recursive: true, force: true });
  });

  const deadline = Date.now() + 10_000;
  let healthy = false;
  let lastHealthErr = null;
  while (Date.now() < deadline) {
    try {
      const r = await fetch(`${serverUrl}/healthz`);
      if (r.ok) {
        healthy = true;
        break;
      }
      lastHealthErr = new Error(`HTTP ${r.status}`);
    } catch (err) {
      lastHealthErr = err;
    }
    await new Promise((r) => setTimeout(r, 40));
  }
  assert.equal(healthy, true, `postbox hub did not become healthy (${lastHealthErr?.message ?? "timeout"})`);

  const tokRes = await fetch(`${serverUrl}/api/tokens`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${ownerToken}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({ scope: "agent", principal_id: "codex-host", label: "codex-agent" }),
  });
  assert.equal(tokRes.status, 201);
  const agentToken = (await tokRes.json()).token;

  const mcp = new StdioMcpClient(CODEX_SERVER_SCRIPT, {
    PATH: process.env.PATH,
    HOME: path.join(root, "home"),
    XDG_DATA_HOME: path.join(root, "xdg"),
    POSTBOX_SERVER: serverUrl,
    POSTBOX_TOKEN: agentToken,
    CODEX_MODEL: "gpt-5.4",
  });
  t.after(() => mcp.close());

  const init = await mcp.request("initialize", {
    protocolVersion: "2024-11-05",
    capabilities: {},
    clientInfo: { name: "codex-cli", version: "0.1.0" },
  });
  assert.equal(init.result.serverInfo.name, "postbox");
  mcp.notify("notifications/initialized");

  const statusResp = await mcp.request("tools/call", {
    name: "postbox_status",
    arguments: {},
  });
  assert.equal(statusResp.result.isError, undefined, JSON.stringify(statusResp.result));
  const statusData = JSON.parse(statusResp.result.content[0].text);
  assert.equal(statusData.harness, "codex");
  assert.equal(statusData.model, "gpt-5.4");
  assert.ok(statusData.peer.startsWith("codex-"), `expected codex peer prefix, got ${statusData.peer}`);

  // Verify live hub /api/peers and /api/activity both carry harness="codex" and model="gpt-5.4".
  const peers = await (
    await fetch(`${serverUrl}/api/peers`, { headers: { Authorization: `Bearer ${ownerToken}` } })
  ).json();
  const codexPeer = peers.find((p) => p.address === statusData.peer);
  assert.ok(codexPeer, `codex peer missing in /api/peers: ${JSON.stringify(peers)}`);
  assert.equal(codexPeer.harness, "codex");
  assert.equal(codexPeer.model, "gpt-5.4");

  const activity = await (
    await fetch(`${serverUrl}/api/activity`, { headers: { Authorization: `Bearer ${ownerToken}` } })
  ).json();
  const node = activity.graph.nodes.find((n) => n.id === statusData.peer);
  assert.ok(node, "codex peer node missing in /api/activity");
  assert.equal(node.harness, "codex");
  assert.equal(node.model, "gpt-5.4");
});

test("Codex install.sh is idempotent, preserves existing config.toml sections, and config.toml model fallback works", async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "postbox-codex-install-"));
  const codexHome = path.join(root, "codex-home");
  fs.mkdirSync(codexHome, { recursive: true, mode: 0o700 });
  const configPath = path.join(codexHome, "config.toml");
  const sentinelAuth = path.join(codexHome, "auth.json");

  fs.writeFileSync(
    configPath,
    [
      'model = "gpt-5.4"',
      "",
      "[mcp_servers.existing]",
      'command = "echo"',
      'args = ["keep-me"]',
      "",
      "[mcp_servers.postbox]",
      'command = "node"',
      'args = ["/old/path/server.mjs"]',
      "",
      "[[projects]]",
      'path = "/work/example"',
      'trust_level = "trusted"',
      "",
    ].join("\n"),
    "utf8",
  );
  // Write a sentinel file to verify install.sh never touches auth.json.
  fs.writeFileSync(sentinelAuth, '{"untouched":true}\n', { mode: 0o600 });

  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  for (let run = 0; run < 2; run += 1) {
    const res = spawnSync("bash", [INSTALL_SCRIPT, "--codex-home", codexHome], {
      encoding: "utf8",
    });
    assert.equal(res.status, 0, `install.sh run ${run + 1} failed: ${res.stderr}`);
  }

  // Reject newline / control-character injection in --install-dir.
  const badRes = spawnSync(
    "bash",
    [INSTALL_SCRIPT, "--codex-home", codexHome, "--install-dir", `${root}/bad\n[evil]`],
    { encoding: "utf8" },
  );
  assert.notEqual(badRes.status, 0, "install.sh must reject newline injection in --install-dir");

  const installedServer = path.join(codexHome, "postbox-mcp", "mcp", "server.mjs");
  const installedDaemon = path.join(codexHome, "postbox-mcp", "mcp", "daemon.mjs");
  assert.ok(fs.existsSync(installedServer), "installed server.mjs missing");
  assert.ok(fs.existsSync(installedDaemon), "installed daemon.mjs missing");
  assert.ok(fs.existsSync(path.join(codexHome, "postbox-mcp", "mcp", "publish_files.mjs")), "installed publish_files.mjs missing");
  assert.equal(fs.readFileSync(sentinelAuth, "utf8"), '{"untouched":true}\n');

  const updatedToml = fs.readFileSync(configPath, "utf8");
  assert.ok(updatedToml.includes('model = "gpt-5.4"'), "top-level model must be preserved");
  assert.ok(updatedToml.includes("[mcp_servers.existing]"), "existing MCP server must be preserved");
  assert.ok(updatedToml.includes("[[projects]]"), "array-of-tables [[projects]] after postbox block must be preserved");
  assert.ok(updatedToml.includes('path = "/work/example"'), "fields inside [[projects]] must be preserved");
  assert.equal(
    (updatedToml.match(/^\[mcp_servers\.postbox\]$/gm) ?? []).length,
    1,
    "idempotent install must keep exactly one [mcp_servers.postbox] table",
  );
  assert.ok(updatedToml.includes(installedServer), "config.toml must reference installed server.mjs");

  // Verify the installed daemon.mjs reads `model = "gpt-5.4"` from config.toml when CODEX_MODEL is unset.
  const { detectModel } = await import(installedDaemon);
  assert.equal(
    detectModel({
      env: { CODEX_HOME: codexHome },
      homedir: root,
      harness: "codex",
    }),
    "gpt-5.4",
  );
});
