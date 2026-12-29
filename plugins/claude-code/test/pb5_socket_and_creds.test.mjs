import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import {
  ensurePostboxConnection,
  loadSavedCredentials,
  writeCredentialsAtomic,
} from "../mcp/daemon.mjs";

function writeCreds(filePath, obj, mode = 0o600) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true, mode: 0o700 });
  fs.writeFileSync(filePath, JSON.stringify(obj, null, 2), { mode });
  if (process.platform !== "win32") {
    fs.chmodSync(filePath, mode);
  }
}

test("PB-M5: MCP loadSavedCredentials rejects 0644, 0666, symlinked, and non-regular credentials.json while accepting 0600", (t) => {
  if (process.platform === "win32") return t.skip("Unix permissions and symlink test");

  const root = fs.mkdtempSync(path.join(os.tmpdir(), "postbox-mcp-pb5-creds-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  const testTok = "tok-mcp-pb5-test";

  // 1. 0644 must be rejected with chmod 600 guidance and zero token leak.
  const creds644 = path.join(root, "mode644", "credentials.json");
  writeCreds(creds644, { server: "https://hub.example.test", token: testTok, scope: "agent" }, 0o644);
  assert.throws(
    () => loadSavedCredentials({ credentialsPath: creds644, onWarning: () => {} }),
    (err) => {
      assert.match(err.message, /chmod 600/i);
      assert.ok(!err.message.includes(testTok), "error must never leak token");
      return true;
    },
  );

  // 2. 0666 must be rejected with chmod 600 guidance.
  const creds666 = path.join(root, "mode666", "credentials.json");
  writeCreds(creds666, { server: "https://hub.example.test", token: testTok, scope: "agent" }, 0o666);
  assert.throws(
    () => loadSavedCredentials({ credentialsPath: creds666, onWarning: () => {} }),
    /chmod 600/i,
  );

  // 3. Symlink to a valid 0600 file must be rejected.
  const realCreds = path.join(root, "real", "credentials.json");
  writeCreds(realCreds, { server: "https://hub.example.test", token: testTok, scope: "agent" }, 0o600);
  const symDir = path.join(root, "sym");
  fs.mkdirSync(symDir, { recursive: true, mode: 0o700 });
  const symCreds = path.join(symDir, "credentials.json");
  fs.symlinkSync(realCreds, symCreds);
  assert.throws(
    () => loadSavedCredentials({ credentialsPath: symCreds, onWarning: () => {} }),
    /symlink/i,
  );

  // 4. Dangling symlink must be rejected.
  const danglingCreds = path.join(symDir, "dangling.json");
  fs.symlinkSync(path.join(root, "does-not-exist.json"), danglingCreds);
  assert.throws(
    () => loadSavedCredentials({ credentialsPath: danglingCreds, onWarning: () => {} }),
    /symlink/i,
  );

  // 5. Non-regular directory at credentials.json must be rejected.
  const dirAsCreds = path.join(root, "dir-as-creds");
  fs.mkdirSync(dirAsCreds, { mode: 0o700 });
  assert.throws(
    () => loadSavedCredentials({ credentialsPath: dirAsCreds, onWarning: () => {} }),
    /non-regular/i,
  );

  // 5b. Oversized 0600 credentials.json (> 64 KiB) must be rejected before reading.
  const oversizedCreds = path.join(root, "oversized", "credentials.json");
  fs.mkdirSync(path.dirname(oversizedCreds), { recursive: true, mode: 0o700 });
  fs.writeFileSync(
    oversizedCreds,
    JSON.stringify({ server: "https://hub.example.test", token: testTok, pad: "x".repeat(70_000) }),
    { mode: 0o600 },
  );
  fs.chmodSync(oversizedCreds, 0o600);
  assert.throws(
    () => loadSavedCredentials({ credentialsPath: oversizedCreds, onWarning: () => {} }),
    /oversized|65536/i,
  );

  // 6. Valid 0600 regular credentials.json loads cleanly.
  const loaded = loadSavedCredentials({ credentialsPath: realCreds, onWarning: () => {} });
  assert.equal(loaded.server, "https://hub.example.test");
  assert.equal(loaded.token, testTok);
  assert.equal(loaded.scope, "agent");
});

test("PB-M5: MCP ensurePostboxConnection rejects symlinked dataDir and insecure credentials without modifying targets", async (t) => {
  if (process.platform === "win32") return t.skip("Unix permissions and symlink test");

  const root = fs.mkdtempSync(path.join(os.tmpdir(), "postbox-mcp-pb5-dir-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  const fakeBin = path.join(root, "never-run.sh");
  fs.writeFileSync(fakeBin, "#!/bin/sh\nexit 99\n", { mode: 0o755 });

  // 1. Symlinked dataDir must be rejected before chmodding or touching target dir.
  const realDir = path.join(root, "real-data-dir");
  fs.mkdirSync(realDir, { mode: 0o755 });
  fs.chmodSync(realDir, 0o755);
  const symDataDir = path.join(root, "sym-data-dir");
  fs.symlinkSync(realDir, symDataDir);

  await assert.rejects(
    () =>
      ensurePostboxConnection({
        dataDir: symDataDir,
        env: { XDG_DATA_HOME: path.join(root, "empty-xdg") },
        homedir: path.join(root, "empty-home"),
        binPath: fakeBin,
        onWarning: () => {},
      }),
    /symlink/i,
  );
  assert.equal(
    fs.statSync(realDir).mode & 0o777,
    0o755,
    "symlink target dataDir permissions must remain untouched",
  );

  // 1b. Symlinked dataDir containing a valid 0600 remote credentials.json must still be rejected.
  writeCreds(
    path.join(realDir, "credentials.json"),
    { server: "https://hub.example.test", token: "tok-inside-symlink-dir", scope: "agent" },
    0o600,
  );
  await assert.rejects(
    () =>
      ensurePostboxConnection({
        dataDir: symDataDir,
        env: { XDG_DATA_HOME: path.join(root, "empty-xdg-sym-remote") },
        homedir: path.join(root, "empty-home-sym-remote"),
        binPath: fakeBin,
        onWarning: () => {},
      }),
    /symlink/i,
  );

  // 1c. Trailing-slash symlink dataDir (symDataDir + "/") must also be rejected without chmodding target.
  await assert.rejects(
    () =>
      ensurePostboxConnection({
        dataDir: `${symDataDir}/`,
        env: { XDG_DATA_HOME: path.join(root, "empty-xdg-trailing") },
        homedir: path.join(root, "empty-home-trailing"),
        binPath: fakeBin,
        onWarning: () => {},
      }),
    /symlink/i,
  );
  assert.equal(
    fs.statSync(realDir).mode & 0o777,
    0o755,
    "trailing-slash symlink target dataDir permissions must remain untouched",
  );

  // 1d. Symlinked default $XDG_DATA_HOME/postbox containing valid 0600 remote credentials must be rejected.
  const xdgSymRoot = path.join(root, "xdg-default-sym");
  fs.mkdirSync(xdgSymRoot, { recursive: true, mode: 0o700 });
  const defaultRealDir = path.join(root, "default-real-postbox");
  fs.mkdirSync(defaultRealDir, { mode: 0o755 });
  fs.chmodSync(defaultRealDir, 0o755);
  writeCreds(
    path.join(defaultRealDir, "credentials.json"),
    { server: "https://hub.example.test", token: "tok-default-symlink-dir", scope: "agent" },
    0o600,
  );
  fs.symlinkSync(defaultRealDir, path.join(xdgSymRoot, "postbox"));
  await assert.rejects(
    () =>
      ensurePostboxConnection({
        env: { XDG_DATA_HOME: xdgSymRoot },
        homedir: path.join(root, "empty-home-default-sym"),
        binPath: fakeBin,
        onWarning: () => {},
      }),
    /symlink/i,
  );
  assert.equal(
    fs.statSync(defaultRealDir).mode & 0o777,
    0o755,
    "default symlinked XDG_DATA_HOME/postbox target permissions must remain untouched",
  );

  // 2. Insecure 0644 credentials.json in dataDir must fail closed and never be overwritten.
  const looseDir = path.join(root, "loose-data-dir");
  const looseCreds = path.join(looseDir, "credentials.json");
  const originalPayload = JSON.stringify({
    server: "https://hub.example.test",
    token: "pbx_keep_untouched",
    scope: "agent",
  });
  fs.mkdirSync(looseDir, { recursive: true, mode: 0o700 });
  fs.writeFileSync(looseCreds, originalPayload, { mode: 0o644 });
  fs.chmodSync(looseCreds, 0o644);

  await assert.rejects(
    () =>
      ensurePostboxConnection({
        dataDir: looseDir,
        env: { XDG_DATA_HOME: path.join(root, "empty-xdg2") },
        homedir: path.join(root, "empty-home2"),
        binPath: fakeBin,
        onWarning: () => {},
      }),
    /chmod 600/i,
  );
  assert.equal(
    fs.readFileSync(looseCreds, "utf8"),
    originalPayload,
    "insecure credentials.json must not be overwritten",
  );
});

test("PB-M5: writeCredentialsAtomic cleans temp file on rename failure and rejects symlink parent dir", (t) => {
  if (process.platform === "win32") return t.skip("Unix permissions and symlink test");

  const root = fs.mkdtempSync(path.join(os.tmpdir(), "postbox-mcp-pb5-write-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  // 1. Rename failure (target path is a directory -> EISDIR) must remove temp credential file.
  const dir = path.join(root, "rename-fail");
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const targetIsDir = path.join(dir, "credentials.json");
  fs.mkdirSync(targetIsDir, { mode: 0o700 });

  assert.throws(() =>
    writeCredentialsAtomic(targetIsDir, {
      server: "http://127.0.0.1:7740",
      token: "pbx_secret_cleanup_test",
      scope: "agent",
    }),
  );
  const leftovers = fs.readdirSync(dir).filter((name) => name.includes(".tmp"));
  assert.deepEqual(
    leftovers,
    [],
    `temp credential files must be cleaned on rename failure; found ${JSON.stringify(leftovers)}`,
  );

  // 2. Symlink parent directory must be rejected without touching target directory.
  const realTargetDir = path.join(root, "real-write-dir");
  fs.mkdirSync(realTargetDir, { mode: 0o755 });
  fs.chmodSync(realTargetDir, 0o755);
  const symWriteDir = path.join(root, "sym-write-dir");
  fs.symlinkSync(realTargetDir, symWriteDir);

  assert.throws(
    () =>
      writeCredentialsAtomic(path.join(symWriteDir, "credentials.json"), {
        server: "http://127.0.0.1:7740",
        token: "pbx_secret_sym_test",
        scope: "agent",
      }),
    /symlink/i,
  );
  assert.equal(fs.readdirSync(realTargetDir).length, 0);
  assert.equal(fs.statSync(realTargetDir).mode & 0o777, 0o755);

  // 3. Trailing-slash symlink parent directory must also be rejected without touching target directory.
  assert.throws(
    () =>
      writeCredentialsAtomic(`${symWriteDir}//credentials.json`, {
        server: "http://127.0.0.1:7740",
        token: "tok-trailing-sym-write",
        scope: "agent",
      }),
    /symlink/i,
  );
  assert.equal(fs.readdirSync(realTargetDir).length, 0);
  assert.equal(fs.statSync(realTargetDir).mode & 0o777, 0o755);
});
