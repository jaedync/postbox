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
  ["discard-archive", "index.mjs:463", "archived.set(wake.id, wake);", "continue;"],
  ["omit-retain", "index.mjs:563", "\"Retained\"", "\"Interrupted\""],
  ["skip-archive", "index.mjs:1374", "=== \"Ready\"", "=== \"Waiting\""],
  ["reuse-epoch", "index.mjs:454", "+= 1", "+= 0"],
  ["forget-delivered", "index.mjs:389", "rememberSeq(delivered, seq);", "delivered.delete(seq);"],
  ["drop-queued", "index.mjs:1358", "ready.push(wake);", "continue;"],
  ["no-idle-watch", "index.mjs:1289", "run === \"Idle\" || ", ""],
  ["current-only", "index.mjs:1486", "!wake ||", "!wake || wake.epoch !== ledger.epoch ||"],
  ["no-continuation", "index.mjs:1536", "continue: true", "continue: false"],
  ["ignore-abort", "index.mjs:582", "\"Interrupted\"", "\"Queued\""],
  ["double-send", "index.mjs:1223", "const result = pi.sendMessage(", "pi.sendMessage(replyMessage(wake), { triggerTurn: false }); const result = pi.sendMessage("],
  ["no-start-watch", "index.mjs:1193", "phase === \"Starting\" || ", ""],
  ["ignore-owner", "index.mjs:441", "accepted.has(wake.event.delivery_id)", "true"],
  ["foreign-id", "forum.mjs:20", "return false;", "return true;"],
  ["late-receipt", "index.mjs:1311", "owner.epoch !== ownerEpoch || ", ""],
  ["old-address", "index.mjs:1309", "undefined : event.notify_peer", "undefined : undefined"],
  ["omit-pickup", "index.mjs:1313", "if (persist(", "if (false && persist("],
  ["no-spill-flag", "replay.mjs:54", "spilled: true", "spilled: false"],
  ["over-cap", "replay.mjs:52", "=== MAX_PENDING", "> MAX_PENDING"],
  ["old-after", "replay.mjs:104", "...state, after", "...state, after: state.after"],
  ["early-drain", "replay.mjs:72", "state.spilled &&", "false &&"],
  ["ignore-rebase", "replay.mjs:35", "initialReplay(event.after)", "state"],
  ["live-close", "replay.mjs:33", "phase: \"Closed\"", "phase: \"Live\""],
  ["hub-slack", "index.mjs:682", "? 0 :", "? 2 :"],
  ["wrong-peer", "index.mjs:728", " || (value.peer && value.peer !== peer)", ""],
  ["skip-rewind", "index.mjs:1116", "current.since", "current.lastSeq"],
  ["self-wake", "connection.mjs:93", "matchesSelfIdentity(event.actor, selfSet) || ", ""],
  ["allow-digest", "connection.mjs:104", "d.kind === \"wake\"", "true"],
  ["stale-cursor", "connection.mjs:202", "nextCursor(state.cursor, event.eventId)", "state.cursor"],
  ["early-retry", "connection.mjs:246", "now < state.nextRetryAt", "false"],
  ["duplicate-context", "index.mjs:1474", " || seen.has(id)", ""],
  ["omit-rescue", "index.mjs:1393", "continue: true", "continue: false"],
  ["block-retained", "forum.mjs:61", " || phase === \"Retained\"", ""],
  ["drop-matches", "client.mjs:879", "if (event.type === \"MATCH\") {", "if (event.type === \"MATCH\") { return {state, emit:false};"],
  ["prior-runtime", "index.mjs:1311", "ledger !== owner || ", ""],
  ["ignore-pickup-overlay", "forum.mjs:37", "=== \"PickingUp\"", "=== \"Never\""],
  ["no-phase", "forum.mjs:43", "volatile?.batchPhase?.get(batch.id) ?? \"Ready\"", "\"Ready\""],
  ["no-retry-delay", "forum.mjs:49", "volatile?.pickup?.get(batch?.id)?.due ?? 0", "0"],
  ["no-reset-timer", "index.mjs:607", "volatile.pickup.clear();", "break;"],
  ["allow-online", "index.mjs:692", "return \"deny\";", "continue;"],
  ["exact-clock", "index.mjs:696", "seen > release.at", "seen >= release.at"],
  ["dup-suffix", "replay.mjs:106", "mergeOrderedUnique(events, suffix())", "[...events, ...suffix()]"],
  ["ignore-direct", "index.mjs:1286", "held.set(wake, \"Wake\");", "if (wake.forum) held.set(wake, \"Wake\");"],
  ["forget-backoff", "connection.mjs:48", "base * 2 ** exponent", "base"],
  ["no-resume", "connection.mjs:152", "state.cursor ?? null", "null"],
  ["pending-only", "index.mjs:557", "allLedgerWakes(ledger)", "ledger.pending.values()"],
  ["forget-retention", "forum.mjs:42", "if (batch.supersededBy)", "if (false)"],
  ["drop-refused", "index.mjs:1203", "held.set(pending, mode);", "if (false) held.set(pending, mode);"],
  ["drop-rejected", "index.mjs:1276", "if (preparing)", "if (false)"],
  ["drop-promise", "index.mjs:1232", "then(accepted, failed)", "then(accepted, reportError)"],
  ["empty-continuation", "index.mjs:1534", "!sent ||", "(!sent && !held.size) ||"],
  ["spill-overlap", "replay.mjs:94", "event.hasMore || ", ""],
  ["stale-drain", "replay.mjs:73", "...state, after", "...state, after, spilled: false"],
  ["stale-batch", "replay.mjs:96", "...state, after, pending", "...state, after, pending, spilled: event.hasMore"],
  ["skip-gap", "index.mjs:1418", "fresh?.size", "false"],
  ["no-deferred-retry", "index.mjs:1228", " || deferred", ""],
  ["other-trigger", "index.mjs:1868", "event?.messageType)", "event?.messageType === \"user\")"],
  ["premature-retry", "index.mjs:1873", "else if (run === \"Preparing\")", "else"],
  ["flat-backoff", "index.mjs:1267", "sendFailures + Number(run === \"Preparing\")", "1"],
  ["repeat-warning", "index.mjs:1207", "message !== lastSendError", "true"],
  ["rewind-drain", "replay.mjs:71", "Math.max(state.after, last)", "last"],
  ["rewind-batch", "replay.mjs:91", "Math.max(state.after, last)", "last"],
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
