import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import test from "node:test";

import {
  currentHolder, foldHolds, holderPhase, parseMachineId, parseProcStat, parsePsLine, probeProcess, reclaimAddress,
} from "../src/address.mjs";

const self = { machine: "m", boot: "b2", space: "s", pid: 10, start: "50" };
const running = (start) => () => ({ phase: "Running", start });

test("only a sure answer frees the address", () => {
  const old = { ...self, pid: 9, start: "40" };
  const never = () => assert.fail("the process table says nothing about this holder");
  assert.equal(holderPhase(old, self, () => ({ phase: "Gone" })), "Dead");
  assert.equal(holderPhase(old, self, running("40")), "Alive");
  assert.equal(holderPhase(old, self, running("41")), "Dead", "the pid belongs to another process now");
  assert.equal(holderPhase(old, self, () => ({ phase: "Unknown" })), "Unknown");
  assert.equal(holderPhase({ ...old, boot: "b1" }, self, never), "Dead", "no process survives a reboot");
  assert.equal(holderPhase({ ...old, machine: "other", boot: "b1" }, self, never), "Unknown");
  assert.equal(holderPhase({ ...old, space: "container" }, self, never), "Unknown");
});

test("only a claim that is in the file and has no rival before it wins", () => {
  const crashed = { op: "hold", peer: "x@m", file: "f", holder: { ...self, pid: 8 } };
  const rival = { ...crashed, holder: { ...self, pid: 9 } };
  const probe = (pid) => (pid === 8 ? { phase: "Gone" } : { phase: "Running", start: self.start });
  const own = { ...crashed, holder: self };
  const stop = (holder) => ({ op: "cursor", peer: "x@m", holder });
  const reclaim = (claim, records, released = null) => reclaimAddress({
    branch: [crashed], all: [crashed], file: "f", self, probe, released, claim: () => claim, reread: () => records,
  });
  const won = { peer: "x@m", since: null };
  assert.deepEqual(reclaim(true, [crashed, own]), won);
  assert.deepEqual(reclaim(true, [crashed, own, rival]), won, "the first claim wins");
  assert.deepEqual(reclaim(true, [rival, stop(rival.holder), own]), won);
  assert.deepEqual(reclaim(true, [crashed, own, stop(rival.holder)]), won, "a late stop ends its own hold only");
  assert.equal(reclaim(true, [crashed, rival, own]), null);
  assert.equal(reclaim(false, [crashed, own]), null, "the claim was not saved");
  assert.equal(reclaim(true, [crashed]), null, "the claim is not in the file");
  assert.equal(reclaim(true, [crashed, own, stop(self)]), null, "the claim is over");
  assert.equal(reclaim(true, [crashed, { ...own, peer: "y@m" }]), null, "the claim is for another address");
  const elsewhere = { ...crashed, file: "original" };
  assert.equal(reclaimAddress({
    branch: [elsewhere], all: [elsewhere], file: "f", self, probe, released: "x@m",
    claim: () => assert.fail("a claim here does not reach the original file"),
  }), null);
  const copy = { ...self, machine: "other" };
  for (const released of [null, "x@m"]) {
    assert.equal(reclaim(true, [{ ...crashed, holder: copy }, stop(copy), own], released), null, "it stays on its machine");
  }
});

test("process table lines", () => {
  const stat = "77 (a ) b) (c) S 1 77 77 0 -1 4194304 103 0 0 0 0 0 0 0 20 0 1 0 45146663 6758400 469";
  assert.deepEqual(parseProcStat(stat), { state: "S", start: "45146663" });
  for (const text of ["", "77 (a", "1 2 3 S 5 6 7 8 9 10 11 12 13 14 15 16 17 18 19 20 21 22 23"]) {
    assert.equal(parseProcStat(text).start, undefined, "without a name there is no start time");
  }
  assert.deepEqual(parsePsLine("Ss+  Tue Dec  9 08:01:02 2026    \n"), { state: "Ss+", start: "Tue Dec 9 08:01:02 2026" });
  assert.deepEqual(parsePsLine(""), { state: "", start: "" });
});

test("a machine ID that other machines can share is no ID", () => {
  const id = "0123456789abcdef0123456789abcdef";
  assert.equal(parseMachineId(`${id}\n`), id);
  for (const text of ["", "uninitialized\n", "0".repeat(32), id.slice(1)]) assert.equal(parseMachineId(text), undefined);
});

test("a stop ends the hold of its own process only", () => {
  const hold = { op: "hold", peer: "x@m", file: null, holder: self };
  const holds = (...records) => [...foldHolds(records).holds.values()].map(({ phase, peer }) => [phase, peer]);
  assert.deepEqual(holds(hold), [["Held", "x@m"]]);
  const stop = { op: "cursor", peer: "x@m", holder: self };
  const old = { op: "cursor", cursor: "4" };
  assert.deepEqual(holds(hold, stop), [["Stopped", "x@m"]]);
  assert.deepEqual(holds(hold, { ...stop, holder: { ...self, pid: 11 } }), [["Held", "x@m"]]);
  assert.deepEqual(holds(hold, { ...old, holder: self }), [["Held", "x@m"]], "the start entry is no stop");
  assert.deepEqual(holds(hold, old), [["Held", "x@m"]]);
  assert.deepEqual(holds(hold, stop, old), [], "a version without holds can use the address now");
  assert.deepEqual(holds(hold, { ...hold, peer: "y@m" }), [["Held", "y@m"]], "one address for each process");
  for (const holder of [null, {}, { ...self, pid: -1 }, { ...self, pid: "10" }, { ...self, start: "" }]) {
    assert.deepEqual(holds({ ...hold, holder }), []);
  }
});

test("the last inbox position follows deliveries and a hub reset", () => {
  const key = "auto-peer:x@m";
  const records = [
    { op: "add", key, auto: true, since: 5 }, { op: "add", key: "watch", since: 1 },
    { op: "pending", key, seq: 9 }, { op: "pending", key: "watch", seq: 12 }, { op: "consume", key, seq: 7 },
  ];
  assert.deepEqual([...foldHolds(records).seen], [[key, 9]]);
  assert.deepEqual([...foldHolds([...records, { op: "reset", head: 3 }]).seen], [[key, 3]]);
  const hubDown = [{ op: "add", key, auto: true, since: null }];
  assert.deepEqual([...foldHolds(hubDown).seen], [], "no position before the first contact");
  assert.deepEqual([...foldHolds([...hubDown, ...records.slice(2)]).seen], [[key, 9]]);
  const stop = { op: "cursor", peer: "x@m", holder: self };
  assert.deepEqual([...foldHolds([...records, { ...stop, cursor: "20" }]).seen], [[key, 20]]);
  assert.deepEqual([...foldHolds([...records, { ...stop, cursor: null }, { op: "cursor", cursor: "30" }]).seen], [[key, 9]]);
});

const supported = ["linux", "darwin"].includes(process.platform);
test("the real process table: this process, a live child, a zombie and kill -9", { skip: !supported }, async (t) => {
  const holder = currentHolder();
  assert.deepEqual(currentHolder(), holder);
  assert.equal(holderPhase(holder, holder), "Alive");
  const child = spawn("/bin/sh", ["-c", "true & echo $!; exec sleep 60"], { stdio: ["ignore", "pipe", "inherit"] });
  const exit = once(child, "exit");
  t.after(() => child.kill("SIGKILL"));
  const [line] = await once(child.stdout, "data");
  const zombie = Number(String(line));
  // The shell became sleep, which never reads the exit code of its child.
  const end = Date.now() + 5000;
  while (probeProcess(zombie).phase !== "Gone" && Date.now() < end) await new Promise((r) => setTimeout(r, 10));
  assert.deepEqual(probeProcess(zombie), { phase: "Gone" });
  const live = probeProcess(child.pid);
  assert.equal(live.phase, "Running");
  assert.equal(holderPhase({ ...holder, pid: child.pid, start: live.start }, holder), "Alive");
  child.kill("SIGKILL");
  await exit;
  assert.equal(holderPhase({ ...holder, pid: child.pid, start: live.start }, holder), "Dead");
});
