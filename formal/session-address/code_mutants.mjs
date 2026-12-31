// Change the address book one place at a time, in a copy, and replay the traces. Each change must fail inside a replay.
// Usage: node formal/session-address/code_mutants.mjs [folder for the copy]
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const BOOK = "crates/postbox-core/src/address.rs";
const changes = [
  ["no-wait", "return Decision::Wait { until };", "let _ = until;"],
  ["hub-start-frees", "None => self.back_until,", "None => 0,"],
  ["late-close", "if !streams.remove(&stream) || !streams.is_empty() {", "if !streams.remove(&stream) {"],
  ["no-stream-grace", "now + self.graces.stream", "now"],
  ["no-start-grace", "now + self.graces.start", "now"],
  ["beat-ignored", "Link::Beating { doubt, until: now + self.graces.back }", "Link::Beating { doubt, until: now }"],
  ["beat-ends-doubt", "Link::Beating { doubt, until: now + self.graces.back }", "Link::Beating { doubt: doubt.min(now), until: now + self.graces.back }"],
  ["oldest-first", "Phase::Free if latest(free, record) =>", "Phase::Free if free.is_none_or(|b: &AddressRecord| record.used_at < b.used_at) =>"],
  ["forget-own", "if let Some(record) = own {", "if let Some(record) = own.filter(|_| false) {"],
  ["take-at-once", "if now < self.back_until { Decision::Wait", "if false { Decision::Wait"],
  ["skip-waiting", "} else { grant(address, 0) }", "} else { grant(address, head) }"],
  ["current-waits", "current.filter(|a| usage(a) == Usage::Unknown)", "current.filter(|_| false)"],
  ["current-before-doubt", "current.filter(|a| usage(a) == Usage::Unknown)", "current.filter(|a| usage(a) == Usage::Unknown || now >= self.back_until)"],
  ["open-unchecked", "self.check(address, principal, window)?;\n        self.last_stream += 1;", "let _ = (principal, window);\n        self.last_stream += 1;"],
  ["any-principal", "record.principal != claim.principal || ", ""],
  ["any-session", " || record.session != claim.session", ""],
  ["old-client-takes", "if all_free { Ok(()) } else { Err(InUse) }", "if all_free { Ok(()) } else { Ok(()) }"],
  ["wrong-window", "if p == principal && w == window => Ok(())", "if p == principal => Ok(())"],
  ["released-holds", "record.holder = Holder::Released { window: window.to_owned() };", ""],
  ["claim-keeps-stream", "} else {\n                self.links", "} else if !matches!(self.links.get(&record.address), Some(Link::Open { .. })) {\n                self.links"],
  ["stop-is-no-use", "let used_at = self.next_use(now);\n        let record = self.records.get_mut(address).ok_or(NotHeld)?;", "let record = self.records.get_mut(address).ok_or(NotHeld)?;\n        let used_at = record.used_at;"],
  ["hub-stop-is-no-use", "record.used_at = book.next_use(now);", "record.used_at = LastUse::At(0);"],
  ["work-stays", "Holder::Released { .. } | Holder::Held { .. } => self.is_idle(r, now),", "Holder::Released { .. } | Holder::Held { .. } => false,"],
  ["older-takes-questions", "(is_settled || usage(a) != Usage::Unknown)", "is_settled && usage(a) != Usage::Taken"],
  ["idle-before-settled", "(is_settled || usage(a) != Usage::Unknown)", "(is_settled || usage(a) != Usage::Taken)"],
  ["idle-keeps-holder", "AddressRecord { holder: Holder::Released { window: window.clone() }, ..record }", "record"],
  ["idle-without-record", "None if usage(address) != Usage::Unknown => continue,", "None if usage(address) != Usage::Unknown || true => continue,"],
  ["record-for-owned", "None if usage(address) != Usage::Unknown => continue,", ""],
  ["any-older", "(*place == 0 || usage(a) == Usage::Unknown)", "(*place == 0 || usage(a) != Usage::Taken)"],
  ["none-older", "(*place == 0 || usage(a) == Usage::Unknown)", "(*place == 0)"],
  ["idle-comes-last", "used_at: LastUse::At(first), ..granted.clone()", "used_at: self.later(now), ..granted.clone()"],
  ["idle-from-running", "Holder::Released { window } => !runs(window),", "Holder::Released { window } => { let _ = runs(window); true }"],
];

function replay(work, name, control = false) {
  const run = spawnSync("cargo", ["test", "--offline", "-p", "postbox-core", "--test", "session_address_conformance"], {
    cwd: work, encoding: "utf8", maxBuffer: 1 << 26, env: { ...process.env, CARGO_TARGET_DIR: join(work, "target") },
  });
  if (run.error) throw run.error;
  const output = run.stdout + run.stderr;
  const mismatch = output.match(/MISMATCH trace [^\n]+/)?.[0];
  if (control ? run.status !== 0 : !mismatch) {
    console.error(`${name}: ${run.status === 0 ? "survived" : "failed outside the replay"}\n${output.slice(-1800)}`);
    process.exitCode = 1;
    return;
  }
  console.log(`${name}: ${control ? "pass" : mismatch.slice(0, 130)}`);
}

function replaceSource(path, source) {
  writeFileSync(path + ".tmp", source, { flag: "wx" });
  renameSync(path + ".tmp", path);
}

const parent = process.argv[2] ?? tmpdir();
mkdirSync(parent, { recursive: true });
const work = mkdtempSync(join(parent, "session-address-mutants-"));
try {
  const files = execFileSync("git", ["ls-files", "-z", "--", "Cargo.toml", "Cargo.lock", "crates", "formal/session-address"], { cwd: root, encoding: "utf8" });
  for (const file of files.split("\0").filter(Boolean)) cpSync(join(root, file), join(work, file));
  replay(work, "control", true);
  const path = join(work, BOOK);
  const clean = readFileSync(path, "utf8");
  for (const [name, from, to] of changes) {
    assert.equal(clean.split(from).length, 2, `${name}: read the changed code in ${BOOK}`);
    replaceSource(path, clean.replace(from, () => to));
    replay(work, name);
  }
  replaceSource(path, clean);
  replay(work, "control", true);
  if (!process.exitCode) console.log(`${changes.length} of ${changes.length} changes caught`);
} finally {
  rmSync(work, { recursive: true, force: true });
}
