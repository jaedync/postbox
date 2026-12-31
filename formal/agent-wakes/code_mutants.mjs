// Change one line of the hub or of the Pi extension in a copy of the repository. The replay of the traces must see it.
// A build error or a failure outside the replay does not count.
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const suite = dirname(fileURLToPath(import.meta.url));
const root = resolve(suite, "../..");
const LIMIT = "crates/postbox-store/src/agent_wakes.rs";
const WAKES = "crates/postbox-server/src/notifications.rs";
const WATCH = "crates/postbox-server/src/federation/post_watches.rs";
const PI = "pi/src/index.mjs";
const changes = [
  ["no-limit", LIMIT, 52, "limit.saturating_sub(used)", "limit + used + to.len()"],
  ["any-post-restarts", LIMIT, 47, " AND via = 'human'", ""],
  ["count-forever", LIMIT, 46, "n.requested_at + ?2 > ?3", "n.requested_at + ?2 + ?3 > 0"],
  ["person-does-not-restart", LIMIT, 47, "via = 'human'", "via = 'nobody'"],
  ["limit-without-answer", WAKES, 199, "drain(woken.len()..)", "drain(woken.len()..).take(0)"],
  ["wakes-itself", WAKES, 145, "caller.as_ref() == Some(", "false && caller.as_ref() == Some("],
  ["wakes-twice", WAKES, 144, "!seen.insert(address.clone())", "seen.insert(address.clone()) && false"],
  ["same-event-for-the-watch", WAKES, 210, "true, &notified", "false, &notified"],
  ["stopped-client-listens", WATCH, 67, "return self.0.remove(&key).is_some()", "Watch::Between(now + NEXT_REQUEST_SECS)"],
  ["one-end-closes-all", WATCH, 65, "*count > 1", "*count > 9"],
  ["no-grace", WATCH, 66, "now + NEXT_REQUEST_SECS", "now"],
  ["watch-shows-all", PI, 1391, " || (!rec?.auto && ownDeliveryComes(ledger, ev))", ""],
  ["ignore-start", PI, 262, "inbox.since === null", "true"],
  ["forget-had", PI, 262, " || ledger.pending.has(seq) || ledger.delivered.has(seq) || ledger.skipped.has(seq)", ""],
  ["wrong-place", PI, 261, "at - here", "at"],
  ["inbox-only", PI, 260, "return false", "return true"],
];
const names = new Set(changes.map(([name]) => name));
assert.equal(names.size, changes.length);
for (const { name } of JSON.parse(readFileSync(join(suite, "fv.json"))).checks) {
  if (name.startsWith("mutant-")) assert.ok(names.has(name.slice(7)), "No code change for " + name);
}

function replay(work, target, file, label, control = false) {
  const rust = file.endsWith(".rs");
  const [command, args, test] = rust
    ? ["cargo", ["test", "--locked", "--offline", "-p", "postbox-server", "--lib", "--"], "the_hub_agrees_with_the_model_of_agent_wakes"]
    : [process.execPath, ["--test", "--test-timeout=180000", "--test-name-pattern"], "the inbox and the watch of a thread agree with the model of agent wakes"];
  const run = spawnSync(command, rust ? [...args, test] : [...args, test, "pi/test/forum_wake.test.mjs"], {
    cwd: work, encoding: "utf8", maxBuffer: 16 * 1024 * 1024,
    env: {
      ...process.env, CARGO_TARGET_DIR: target, CARGO_BUILD_JOBS: "4", CARGO_INCREMENTAL: "0", CARGO_TERM_COLOR: "never",
      CARGO_PROFILE_DEV_DEBUG: "0", CARGO_PROFILE_TEST_DEBUG: "0",
    },
  });
  if (run.error) throw run.error;
  const output = run.stdout + run.stderr;
  const mismatch = output.match(/trace \d+ step \d+[^\n]*/);
  const passed = run.status === 0 && output.includes(rust ? "test result: ok. 1 passed" : "# pass 1") || run.status === 0 && /ℹ pass 1/.test(output);
  const caught = run.status === (rust ? 101 : 1) && mismatch && output.includes(rust ? "test result: FAILED" : "AssertionError");
  if (control ? !passed : !caught) {
    throw new Error(label + (run.status === 0 ? " survived" : " failed outside the replay") + "\n" + output.slice(-3000));
  }
  console.log(label + ": " + (control ? "pass" : mismatch[0].slice(0, 120)));
}

function replaceSource(path, source) {
  const tmpPath = path + ".tmp";
  writeFileSync(tmpPath, source, { flag: "wx" });
  renameSync(tmpPath, path);
}

const parent = process.env.CARGO_TARGET_DIR ?? tmpdir();
mkdirSync(parent, { recursive: true });
const work = mkdtempSync(join(parent, "agent-wakes-mutants-"));
const target = join(work, "target");
try {
  const files = execFileSync("git", ["ls-files", "-z", "--", "Cargo.toml", "Cargo.lock", "THIRD_PARTY_NOTICES.md", "crates", "web", "pi", "formal/agent-wakes"], { cwd: root, encoding: "utf8" });
  for (const file of files.split("\0").filter(Boolean)) cpSync(join(root, file), join(work, file));
  for (const file of [LIMIT, PI]) replay(work, target, file, "control of " + file, true);
  for (const [name, file, line, from, to] of changes) {
    const path = join(work, file);
    const clean = readFileSync(path, "utf8");
    const lines = clean.split("\n");
    assert.equal(lines[line - 1]?.split(from).length, 2, name + ": read the changed code at " + file + ":" + line);
    lines[line - 1] = lines[line - 1].replace(from, () => to);
    replaceSource(path, lines.join("\n"));
    replay(work, target, file, name);
    replaceSource(path, clean);
  }
  for (const file of [LIMIT, PI]) replay(work, target, file, "control of " + file, true);
  console.log(changes.length + " of " + changes.length + " changes caught");
} finally {
  rmSync(work, { recursive: true, force: true });
}
