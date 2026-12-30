import test from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";

import {
  PostboxClient,
  credentialSearchPaths,
  loadSavedCredentials,
  resolveClientConfig,
  serversMatch,
} from "../src/client.mjs";

function findOrBuildPostboxBinary() {
  if (process.env.POSTBOX_BIN && fs.existsSync(process.env.POSTBOX_BIN)) {
    return process.env.POSTBOX_BIN;
  }
  const targetDir =
    process.env.CARGO_TARGET_DIR ||
    path.resolve(import.meta.dirname, "../../../.shared-target");
  const binPath = path.join(targetDir, "debug", "postbox");
  if (fs.existsSync(binPath)) {
    return binPath;
  }
  const repoRoot = path.resolve(import.meta.dirname, "../..");
  const res = spawnSync("cargo", ["build", "--offline", "-p", "postbox-cli"], {
    cwd: repoRoot,
    env: {
      ...process.env,
      PATH: `${process.env.HOME}/.cargo/bin:${process.env.PATH ?? ""}`,
      CARGO_TARGET_DIR: targetDir,
    },
    stdio: "pipe",
    encoding: "utf8",
  });
  if (res.status !== 0) {
    throw new Error(`cargo build failed (${res.status}): ${res.stderr}`);
  }
  return binPath;
}

function getFreePort() {
  return new Promise((resolve, reject) => {
    const candidate = 20_000 + Math.floor(Math.random() * 25_000);
    const srv = net.createServer();
    srv.unref();
    const tryListen = (port) => {
      srv.once("error", () => {
        if (port !== 0) {
          tryListen(0);
        } else {
          reject(new Error("could not allocate free port"));
        }
      });
      srv.listen(port, "127.0.0.1", () => {
        const addr = srv.address();
        const bound = typeof addr === "object" && addr ? addr.port : 0;
        srv.close(() => resolve(bound));
      });
    };
    tryListen(candidate);
  });
}

async function waitForHealthz(baseUrl, timeoutMs = 30_000) {
  const deadline = Date.now() + timeoutMs;
  let lastErr = null;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`${baseUrl}/healthz`);
      if (res.ok) return;
      lastErr = new Error(`HTTP ${res.status}`);
    } catch (err) {
      lastErr = err;
    }
    await new Promise((r) => setTimeout(r, 30));
  }
  throw new Error(
    `postbox daemon did not respond on ${baseUrl}/healthz within ${timeoutMs} ms (${lastErr?.message ?? "no response"})`,
  );
}

function writeCreds(filePath, obj, mode = 0o600) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, JSON.stringify(obj, null, 2), { mode });
  fs.chmodSync(filePath, mode);
}

test("credentialSearchPaths orders XDG_DATA_HOME, ~/.local/share, and ~/.config cleanly", () => {
  const home = "/tmp/fake-home-postbox";
  const paths = credentialSearchPaths({
    env: { XDG_DATA_HOME: "/tmp/custom-xdg" },
    homedir: home,
  });
  assert.deepEqual(paths, [
    path.join("/tmp/custom-xdg", "postbox", "credentials.json"),
    path.join(home, ".local", "share", "postbox", "credentials.json"),
    path.join(home, ".config", "postbox", "credentials.json"),
  ]);

  const deduped = credentialSearchPaths({
    env: { XDG_DATA_HOME: path.join(home, ".local", "share") },
    homedir: home,
  });
  assert.deepEqual(deduped, [
    path.join(home, ".local", "share", "postbox", "credentials.json"),
    path.join(home, ".config", "postbox", "credentials.json"),
  ]);
});

test("loadSavedCredentials resolves priority order, rejects loose POSIX permissions and symlinks, and handles corrupt files", (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "postbox-creds-unit-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  const xdgDir = path.join(root, "xdg");
  const homeDir = path.join(root, "home");
  const xdgCreds = path.join(xdgDir, "postbox", "credentials.json");
  const localShareCreds = path.join(homeDir, ".local", "share", "postbox", "credentials.json");
  const configCreds = path.join(homeDir, ".config", "postbox", "credentials.json");

  // 1. Missing files return null without warnings or errors.
  const warningsEmpty = [];
  assert.equal(
    loadSavedCredentials({
      env: { XDG_DATA_HOME: xdgDir },
      homedir: homeDir,
      onWarning: (w) => warningsEmpty.push(w),
    }),
    null,
  );
  assert.equal(warningsEmpty.length, 0);

  // 2. Falls back to ~/.config/postbox/credentials.json when earlier files are absent.
  const secretToken = "pbx_test_secret_never_log_1234";
  writeCreds(configCreds, { server: "https://hub.example.test/", token: secretToken }, 0o600);
  const fromConfig = loadSavedCredentials({
    env: { XDG_DATA_HOME: xdgDir },
    homedir: homeDir,
    onWarning: () => {},
  });
  assert.equal(fromConfig.server, "https://hub.example.test");
  assert.equal(fromConfig.token, secretToken);
  assert.equal(fromConfig.path, configCreds);

  // 3. ~/.local/share overrides ~/.config.
  writeCreds(localShareCreds, { server: "http://127.0.0.1:7741", token: "tok-local-share" }, 0o600);
  const fromLocalShare = loadSavedCredentials({
    env: { XDG_DATA_HOME: xdgDir },
    homedir: homeDir,
    onWarning: () => {},
  });
  assert.equal(fromLocalShare.server, "http://127.0.0.1:7741");
  assert.equal(fromLocalShare.token, "tok-local-share");

  // 4. Corrupt JSON in XDG_DATA_HOME warns gracefully and falls through to ~/.local/share.
  fs.mkdirSync(path.dirname(xdgCreds), { recursive: true });
  fs.writeFileSync(xdgCreds, "{not valid json", { mode: 0o600 });
  const warningsCorrupt = [];
  const afterCorrupt = loadSavedCredentials({
    env: { XDG_DATA_HOME: xdgDir },
    homedir: homeDir,
    onWarning: (w) => warningsCorrupt.push(w),
  });
  assert.equal(afterCorrupt.token, "tok-local-share");
  assert.ok(warningsCorrupt.some((w) => /invalid|parse|corrupt/i.test(w)));

  // 5. Loose permissions (0644 and 0666) and symlinks must be rejected without leaking token.
  if (process.platform !== "win32") {
    writeCreds(xdgCreds, { server: "http://127.0.0.1:7742", token: secretToken }, 0o644);
    assert.throws(
      () =>
        loadSavedCredentials({
          env: { XDG_DATA_HOME: xdgDir },
          homedir: homeDir,
          onWarning: () => {},
        }),
      (err) => {
        assert.match(err.message, /chmod 600/i);
        assert.ok(!err.message.includes(secretToken), "error must never leak token");
        return true;
      },
    );

    writeCreds(xdgCreds, { server: "http://127.0.0.1:7742", token: secretToken }, 0o666);
    assert.throws(
      () =>
        loadSavedCredentials({
          env: { XDG_DATA_HOME: xdgDir },
          homedir: homeDir,
          onWarning: () => {},
        }),
      (err) => {
        assert.match(err.message, /chmod 600/i);
        assert.ok(!err.message.includes(secretToken), "error must never leak token");
        return true;
      },
    );

    // Symlinked credentials.json pointing to a valid 0600 file must be rejected.
    fs.unlinkSync(xdgCreds);
    fs.symlinkSync(localShareCreds, xdgCreds);
    assert.throws(
      () =>
        loadSavedCredentials({
          env: { XDG_DATA_HOME: xdgDir },
          homedir: homeDir,
          onWarning: () => {},
        }),
      /symlink/i,
    );

    // Dangling symlink must also be rejected.
    fs.unlinkSync(xdgCreds);
    fs.symlinkSync(path.join(root, "missing-creds.json"), xdgCreds);
    assert.throws(
      () =>
        loadSavedCredentials({
          env: { XDG_DATA_HOME: xdgDir },
          homedir: homeDir,
          onWarning: () => {},
        }),
      /symlink/i,
    );

    // Non-regular directory at credentials.json must be rejected.
    fs.unlinkSync(xdgCreds);
    fs.mkdirSync(xdgCreds, { mode: 0o700 });
    assert.throws(
      () =>
        loadSavedCredentials({
          env: { XDG_DATA_HOME: xdgDir },
          homedir: homeDir,
          onWarning: () => {},
        }),
      /non-regular/i,
    );
    fs.rmdirSync(xdgCreds);

    // Oversized 0600 credentials.json (> 64 KiB) must be rejected.
    writeCreds(
      xdgCreds,
      { server: "http://127.0.0.1:7742", token: secretToken, pad: "x".repeat(70_000) },
      0o600,
    );
    assert.throws(
      () =>
        loadSavedCredentials({
          env: { XDG_DATA_HOME: xdgDir },
          homedir: homeDir,
          onWarning: () => {},
        }),
      /oversized|65536/i,
    );
    fs.unlinkSync(xdgCreds);
  }
});

test("PostboxClient config resolution follows strict priority: options > env > credentials.json > default", (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "postbox-prio-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  const xdgDir = path.join(root, "xdg");
  const homeDir = path.join(root, "home");
  const credsFile = path.join(xdgDir, "postbox", "credentials.json");
  writeCreds(credsFile, { server: "http://127.0.0.1:7800", token: "tok-from-file" }, 0o600);

  // Tier 4: default when no options, env, or credentials exist.
  const emptyRoot = path.join(root, "empty");
  const defaultCfg = resolveClientConfig(
    {},
    { env: { XDG_DATA_HOME: emptyRoot }, homedir: emptyRoot, onWarning: () => {} },
  );
  assert.equal(defaultCfg.baseUrl, "http://127.0.0.1:7740");
  assert.equal(defaultCfg.token, null);
  assert.equal(defaultCfg.socketPath, path.join(emptyRoot, "postbox", "local.sock"));

  // Tier 3: credentials.json used when env and options are unset.
  const fileClient = new PostboxClient({
    env: { XDG_DATA_HOME: xdgDir },
    homedir: homeDir,
    onWarning: () => {},
  });
  assert.equal(fileClient.baseUrl, "http://127.0.0.1:7800");
  assert.equal(fileClient.token, "tok-from-file");
  assert.equal(fileClient.credentialsPath, credsFile);

  // Tier 2: POSTBOX_SERVER + POSTBOX_TOKEN override credentials.json.
  const envServerClient = new PostboxClient({
    env: {
      XDG_DATA_HOME: xdgDir,
      POSTBOX_SERVER: "http://127.0.0.1:7801/",
      POSTBOX_TOKEN: "tok-from-env",
    },
    homedir: homeDir,
    onWarning: () => {},
  });
  assert.equal(envServerClient.baseUrl, "http://127.0.0.1:7801");
  assert.equal(envServerClient.token, "tok-from-env");

  // Tier 2: POSTBOX_URL overrides POSTBOX_SERVER.
  const envUrlClient = new PostboxClient({
    env: {
      XDG_DATA_HOME: xdgDir,
      POSTBOX_URL: "http://127.0.0.1:7802",
      POSTBOX_SERVER: "http://127.0.0.1:7801",
      POSTBOX_TOKEN: "tok-from-env",
    },
    homedir: homeDir,
    onWarning: () => {},
  });
  assert.equal(envUrlClient.baseUrl, "http://127.0.0.1:7802");

  // Tier 1: explicit options override env and credentials.json.
  const optClient = new PostboxClient({
    baseUrl: "http://127.0.0.1:7803/",
    token: "tok-from-opt",
    env: {
      XDG_DATA_HOME: xdgDir,
      POSTBOX_URL: "http://127.0.0.1:7802",
      POSTBOX_TOKEN: "tok-from-env",
    },
    homedir: homeDir,
    onWarning: () => {},
  });
  assert.equal(optClient.baseUrl, "http://127.0.0.1:7803");
  assert.equal(optClient.token, "tok-from-opt");

  // Explicit token: null disables env and credentials.json fallback.
  const noTokClient = new PostboxClient({
    token: null,
    env: {
      XDG_DATA_HOME: xdgDir,
      POSTBOX_TOKEN: "tok-from-env",
    },
    homedir: homeDir,
    onWarning: () => {},
  });
  assert.equal(noTokClient.token, null);
});

test("Q1: PostboxClient keeps saved token bound to its saved server and refuses cross-server reuse", (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "postbox-pi-q1-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  const xdgDir = path.join(root, "xdg");
  const credsFile = path.join(xdgDir, "postbox", "credentials.json");
  writeCreds(credsFile, { server: "https://hub-a.example/", token: "tok-hub-a" }, 0o600);

  assert.equal(serversMatch("https://hub-a.example", "https://HUB-A.EXAMPLE:443/"), true);
  assert.equal(serversMatch("https://hub-a.example", "https://hub-b.example"), false);

  // Explicit options.baseUrl pointing at hub B must NOT attach hub A's saved token.
  const otherOpt = resolveClientConfig(
    { baseUrl: "https://hub-b.example", env: { XDG_DATA_HOME: xdgDir }, homedir: root, onWarning: () => {} },
  );
  assert.equal(otherOpt.baseUrl, "https://hub-b.example");
  assert.equal(otherOpt.token, null);
  assert.equal(otherOpt.credentialsPath, null);

  // Explicit POSTBOX_SERVER pointing at hub B must NOT attach hub A's saved token.
  const otherEnv = resolveClientConfig(
    { env: { XDG_DATA_HOME: xdgDir, POSTBOX_SERVER: "http://127.0.0.1:18090" }, homedir: root, onWarning: () => {} },
  );
  assert.equal(otherEnv.baseUrl, "http://127.0.0.1:18090");
  assert.equal(otherEnv.token, null);

  // Normalized matching explicit server loads hub A's saved token.
  const sameNormalized = resolveClientConfig(
    { baseUrl: "https://HUB-A.EXAMPLE:443/", env: { XDG_DATA_HOME: xdgDir }, homedir: root, onWarning: () => {} },
  );
  assert.equal(sameNormalized.token, "tok-hub-a");
  assert.equal(sameNormalized.credentialsPath, credsFile);

  // L1: malformed credentials.json missing `server` must never attach its token to DEFAULT_BASE_URL.
  const malformedXdg = path.join(root, "xdg-malformed");
  const malformedFile = path.join(malformedXdg, "postbox", "credentials.json");
  writeCreds(malformedFile, { token: "tok-missing-server" }, 0o600);
  const malformedCfg = resolveClientConfig({
    env: { XDG_DATA_HOME: malformedXdg },
    homedir: root,
    onWarning: () => {},
  });
  assert.equal(malformedCfg.baseUrl, "http://127.0.0.1:7740");
  assert.equal(malformedCfg.token, null);
  assert.equal(malformedCfg.credentialsPath, null);
});

test("live zero-env PostboxClient loads bootstrapped credentials.json and talks to real postbox daemon", async (t) => {
  const binPath = findOrBuildPostboxBinary();
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "postbox-pi-zeroenv-"));
  const xdgDir = path.join(root, "xdg");
  const dataDir = path.join(xdgDir, "postbox");
  fs.mkdirSync(dataDir, { recursive: true, mode: 0o700 });

  const port = await getFreePort();
  const baseUrl = `http://127.0.0.1:${port}`;

  // Bootstrap real human token via postbox binary.
  const boot = spawnSync(
    binPath,
    ["--data-dir", dataDir, "token", "bootstrap", "--principal", "owner", "--label", "pi-zeroenv"],
    { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] },
  );
  assert.equal(boot.status, 0, `bootstrap failed: ${boot.stderr}`);
  const bootJson = JSON.parse(boot.stdout);
  assert.ok(typeof bootJson.token === "string" && bootJson.token.length > 0);

  // Save 0600 credentials.json in $XDG_DATA_HOME/postbox/credentials.json.
  const credsPath = path.join(dataDir, "credentials.json");
  writeCreds(credsPath, { server: baseUrl, token: bootJson.token, scope: bootJson.scope }, 0o600);

  // Spawn real postbox daemon on ephemeral port.
  const child = spawn(
    binPath,
    ["--data-dir", dataDir, "serve", "--local", "--addr", `127.0.0.1:${port}`],
    { stdio: ["ignore", "pipe", "pipe"] },
  );

  // Save & clear process.env Postbox vars to verify true zero-env `new PostboxClient()`.
  const savedEnv = {
    XDG_DATA_HOME: process.env.XDG_DATA_HOME,
    POSTBOX_URL: process.env.POSTBOX_URL,
    POSTBOX_SERVER: process.env.POSTBOX_SERVER,
    POSTBOX_TOKEN: process.env.POSTBOX_TOKEN,
    POSTBOX_SOCKET: process.env.POSTBOX_SOCKET,
  };
  process.env.XDG_DATA_HOME = xdgDir;
  delete process.env.POSTBOX_URL;
  delete process.env.POSTBOX_SERVER;
  delete process.env.POSTBOX_TOKEN;
  delete process.env.POSTBOX_SOCKET;

  t.after(async () => {
    for (const [key, val] of Object.entries(savedEnv)) {
      if (val === undefined) delete process.env[key];
      else process.env[key] = val;
    }
    if (!child.killed) {
      child.kill("SIGTERM");
      await new Promise((resolve) => {
        const timer = setTimeout(() => {
          child.kill("SIGKILL");
          resolve();
        }, 3000);
        child.once("exit", () => {
          clearTimeout(timer);
          resolve();
        });
      });
    }
    fs.rmSync(root, { recursive: true, force: true });
  });

  await waitForHealthz(baseUrl);

  const client = new PostboxClient();
  t.after(() => client.close());

  assert.equal(client.baseUrl, baseUrl);
  assert.equal(client.token, bootJson.token);
  assert.equal(client.credentialsPath, credsPath);

  const health = await client.healthz();
  assert.equal(health.status, "ok");

  const published = await client.publishArtifact({
    title: "Zero-env Pi check",
    kind: "markdown",
    body: "# Ready\nLoaded credentials automatically.",
  });
  assert.ok(published.artifact.id);
  assert.equal(published.revision.rev, 1);

  const threads = await client.listThreads();
  assert.ok(Array.isArray(threads));
});
