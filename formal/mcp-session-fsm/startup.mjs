import assert from "node:assert/strict";
import { chmodSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, symlinkSync } from "node:fs";
import { join } from "node:path";
import { expireStartup } from "./child.mjs";
import { drain } from "./wire.mjs";

export function startup(scenario, hub, resolve, options, child) {
  const { dataDir } = options;
  const credentials = join(dataDir, "credentials.json");
  const pid = join(dataDir, "postbox.pid");
  const link = scenario === "BadDir";
  if (link) symlinkSync(options.homedir, dataDir);
  else {
    mkdirSync(dataDir);
    chmodSync(dataDir, 0o750);
  }
  let result, error, done;
  const overrides = {
    Remote: { serverUrl: "http://" + hub.addr, token: child.marker },
    BadBind: { localAddr: "localhost:0" }, Warm: { token: child.marker },
  };
  async function drive(op) {
    switch (op) {
      case "Resolve":
        done = hub.dial(() => resolve({ ...options, ...overrides[scenario] }))
          .then(value => { result = value; }, err => { error = err; });
        break;
      case "Existing":
        // Install the fault during the HTTP await, after saved-file lookup.
        if (scenario === "FileLink") symlinkSync("absent", credentials);
        if (scenario === "RenameError") mkdirSync(credentials);
        await hub.reply("dial");
        break;
      case "Launch": await hub.reply("dial", 503); break;
      case "Listening":
        if (scenario === "StartFailed") expireStartup();
        await hub.reply("probe", scenario === "StartFailed" ? 503 : 200);
        break;
      case "Inspect": return;
      default: throw new Error("Unknown daemon action: " + op);
    }
    await drain();
  }
  function snapshot() {
    const files = link ? [] : readdirSync(dataDir);
    const saved = files.includes("credentials.json") && lstatSync(credentials).isFile();
    const stage = error ? "Rejected" : result?.state.kind ?? child.stages.at(-1) ?? "Initial";
    if (saved) {
      const payload = JSON.parse(readFileSync(credentials, "utf8"));
      assert.equal(payload.server, "http://" + hub.addr);
      assert.ok(payload.token === child.marker, "wrong synthetic marker");
    }
    const ownsPid = existsSync(pid);
    if (ownsPid) assert.equal(JSON.parse(readFileSync(pid, "utf8")).pid, process.pid);
    return {
      stage, privateDir: !link && (lstatSync(dataDir).mode & 0o777) === 0o700,
      bound: hub.traffic.some(r => r.kind === "dial"),
      boots: child.stages.filter(s => s === "Bootstrapping").length,
      saved, privateFile: saved && (lstatSync(credentials).mode & 0o777) === 0o600,
      temp: files.some(file => file.endsWith(".tmp")), launches: child.launches,
      ownsPid, hasToken: !!result?.token && result.token === child.marker,
      consistent: !result || (result.serverUrl === "http://" + hub.addr && result.spawned === ownsPid
        && result.mode === (stage === "RemoteReady" ? "remote" : "local")
        && (stage !== "LocalReady" || (result.state.spawned === ownsPid && !!child.child?.detached === ownsPid))),
    };
  }
  async function finish() {
    for (const kind of ["dial", "probe"]) if (hub.pending(kind).length) await hub.reply(kind);
    await done;
    if (error) {
      const expected = { StartFailed: /daemon exited early/, BadDir: /symlink data directory/, BadBind: /Invalid local Postbox port/,
        FileLink: /symlink credentials file/, RenameError: /EISDIR|ENOTDIR/, WrongScope: /unexpected scope/ };
      assert.match(error.message, expected[scenario] ?? /unexpected daemon rejection/);
    }
  }
  return { drive, snapshot, finish };
}
