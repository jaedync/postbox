// Run each mutation in a new process. Import and syntax failures are not kills.
import { cpSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import assert from "node:assert/strict";

const suite = dirname(fileURLToPath(import.meta.url));
const root = resolve(suite, "../..");
const test = "pi/test/pi_wake_ledger_conformance.test.mjs";
const changes = [
  ["discard-archive", "index.mjs:384", "archived.set(wake.id, wake);", "continue;"],
  ["omit-retain", "index.mjs:475", "\"Retained\"", "\"Interrupted\""],
  ["skip-archive", "index.mjs:1106", "=== \"Ready\"", "=== \"Waiting\""],
  ["reuse-epoch", "index.mjs:375", "+= 1", "+= 0"],
  ["forget-delivered", "index.mjs:323", "rememberSeq(delivered, seq);", "delivered.delete(seq);"],
  ["drop-queued", "index.mjs:1090", "ready.push(wake);", "continue;"],
  ["no-idle-watch", "index.mjs:1028", "run === \"Idle\" || ", ""],
  ["current-only", "index.mjs:1205", "!wake ||", "!wake || wake.epoch !== ledger.epoch ||"],
  ["no-continuation", "index.mjs:1249", "continue: true", "continue: false"],
  ["ignore-abort", "index.mjs:493", "\"Interrupted\"", "\"Queued\""],
  ["double-send", "index.mjs:988", "pi.sendMessage(", "for (let i = 0; i < 2; i++) pi.sendMessage("],
  ["no-start-watch", "index.mjs:993", "watchForIdle();", "heldTimer = null;"],
  ["ignore-owner", "index.mjs:362", "accepted.has(wake.event.delivery_id)", "true"],
  ["foreign-id", "forum.mjs:20", "return false;", "return true;"],
  ["late-receipt", "index.mjs:1043", "owner.epoch !== ownerEpoch || ", ""],
  ["old-address", "index.mjs:1041", "undefined : event.notify_peer", "undefined : undefined"],
  ["omit-pickup", "index.mjs:1045", "if (persist(", "if (false && persist("],
  ["no-spill-flag", "replay.mjs:54", "spilled: true", "spilled: false"],
  ["over-cap", "replay.mjs:52", "=== MAX_PENDING", "> MAX_PENDING"],
  ["old-after", "replay.mjs:86", "...state, after", "...state, after: state.after"],
  ["early-drain", "replay.mjs:61", "state.spilled &&", "false &&"],
  ["ignore-rebase", "replay.mjs:35", "initialReplay(event.after)", "state"],
  ["live-close", "replay.mjs:33", "phase: \"Closed\"", "phase: \"Live\""],
  ["hub-slack", "index.mjs:580", "? 0 :", "? 2 :"],
  ["wrong-peer", "index.mjs:626", " || (value.peer && value.peer !== peer)", ""],
  ["skip-rewind", "index.mjs:916", "current.since", "current.lastSeq"],
  ["self-wake", "connection.mjs:93", "matchesSelfIdentity(event.actor, selfSet) || ", ""],
  ["allow-digest", "connection.mjs:104", "d.kind === \"wake\"", "true"],
  ["stale-cursor", "connection.mjs:202", "nextCursor(state.cursor, event.eventId)", "state.cursor"],
  ["early-retry", "connection.mjs:246", "now < state.nextRetryAt", "false"],
  ["duplicate-context", "index.mjs:1193", " || seen.has(id)", ""],
  ["omit-rescue", "index.mjs:1125", "continue: true", "continue: false"],
  ["block-retained", "forum.mjs:60", " || phase === \"Retained\"", ""],
  ["drop-matches", "client.mjs:870", "if (event.type === \"MATCH\") {", "if (event.type === \"MATCH\") { return {state, emit:false};"],
  ["prior-runtime", "index.mjs:1043", "ledger !== owner || ", ""],
  ["ignore-pickup-overlay", "forum.mjs:37", "=== \"PickingUp\"", "=== \"Never\""],
  ["no-phase", "forum.mjs:42", "volatile?.batchPhase?.get(batch.id) ?? \"Ready\"", "\"Ready\""],
  ["no-retry-delay", "forum.mjs:48", "volatile?.pickup?.get(batch?.id)?.due ?? 0", "0"],
  ["no-reset-timer", "index.mjs:514", "volatile.pickup.clear();", "break;"],
  ["allow-online", "index.mjs:590", "return \"deny\";", "continue;"],
  ["later-clock", "index.mjs:594", "seen > release.at", "seen >= release.at"],
  ["omit-suffix", "replay.mjs:91", "mergeOrderedUnique(events, state.pending)", "[...events, ...state.pending]"],
  ["ignore-direct", "index.mjs:1025", "held.add(wake);", "if (wake.forum) held.add(wake);"],
  ["forget-backoff", "connection.mjs:48", "base * 2 ** exponent", "base"],
  ["no-resume", "connection.mjs:152", "state.cursor ?? null", "null"],
];
const { checks } = JSON.parse(readFileSync(join(suite, "fv.json")));
const names = new Set(changes.map(([name]) => name));
assert.equal(names.size, changes.length);
for (const { name } of checks) {
  if (name.startsWith("mutant-")) assert.ok(names.has(name.slice(7)), "Missing JS change: " + name);
}

function replay(work, label, control = false) {
  const run = spawnSync(process.execPath, ["--test", "--test-timeout=60000", test], {
    cwd: work, encoding: "utf8", maxBuffer: 4 * 1024 * 1024,
  });
  if (run.error) throw run.error;
  const output = run.stdout + run.stderr;
  const mismatch = output.match(/MISMATCH trace [^\n]+/);
  if (control ? run.status !== 0 : run.status !== 1 || !mismatch) {
    throw new Error(label + (run.status === 0 ? " survived" : " failed outside replay") + "\n" + output.slice(-1800));
  }
  console.log(label + ": " + (control ? "pass" : mismatch[0].slice(0, 130)));
}

function replaceSource(path, source) {
  const tmpPath = path + ".tmp";
  writeFileSync(tmpPath, source, { flag: "wx" });
  renameSync(tmpPath, path);
}

function mutate(work, [name, site, from, to]) {
  const [file, line] = site.split(":");
  const path = join(work, "pi/src", file);
  const clean = readFileSync(path, "utf8");
  const lines = clean.split("\n");
  const index = Number(line) - 1;
  assert.equal(lines[index]?.split(from).length, 2, "Review drift at " + site);
  lines[index] = lines[index].replace(from, to);
  try {
    replaceSource(path, lines.join("\n"));
    replay(work, name);
  } finally { replaceSource(path, clean); }
}

const work = mkdtempSync(join(tmpdir(), "wake-replay-"));
try {
  for (const file of ["pi/src", test, "formal/pi-wake-ledger"]) {
    cpSync(join(root, file), join(work, file), { recursive: true });
  }
  replay(work, "control before", true);
  for (const change of changes) mutate(work, change);
  replay(work, "control after", true);
  console.log(changes.length + " changes caught");
} finally { rmSync(work, { recursive: true, force: true }); }
