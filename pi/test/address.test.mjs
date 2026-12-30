import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import test from "node:test";

import {
  currentHolder, foldHolds, holderPhase, parseProcStat, parsePsLine, probeProcess, reclaimAddress,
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

test("a claim that did not reach the file cannot win against a live holder", () => {
  const crashed = { op: "hold", peer: "x@m", file: "f", holder: { ...self, pid: 8 } };
  const rival = { ...crashed, holder: { ...self, pid: 9 } };
  const probe = (pid) => (pid === 8 ? { phase: "Gone" } : { phase: "Running", start: self.start });
  const reclaim = (claim, ...later) => reclaimAddress({
    branch: [crashed], all: [crashed], file: "f", self, probe, claim: () => claim, reread: () => [crashed, ...later],
  });
  assert.equal(reclaim(true, rival), null);
  assert.equal(reclaim(false), null, "the claim was not saved");
  assert.deepEqual(reclaim(true, { ...crashed, holder: self }, rival), { peer: "x@m", since: null });
});

test("process table lines", () => {
  const stat = "77 (a ) b) (c) S 1 77 77 0 -1 4194304 103 0 0 0 0 0 0 0 20 0 1 0 45146663 6758400 469";
  assert.deepEqual(parseProcStat(stat), { state: "S", start: "45146663" });
  assert.deepEqual(parsePsLine("Ss+  Tue Dec  9 08:01:02 2026    \n"), { state: "Ss+", start: "Tue Dec 9 08:01:02 2026" });
  assert.deepEqual(parsePsLine(""), { state: "", start: "" });
});

test("a released address has no holder, and an unconfirmed stop keeps it", () => {
  const hold = { op: "hold", peer: "x@m", file: null, holder: self };
  const holds = (...records) => [...foldHolds(records).holds.values()].map(({ phase, peer }) => [phase, peer]);
  assert.deepEqual(holds(hold), [["Held", "x@m"]]);
  assert.deepEqual(holds(hold, { op: "cursor", peer: "x@m", releasedAt: 5 }), []);
  assert.deepEqual(holds(hold, { op: "cursor", peer: "x@m" }), [["Stopped", "x@m"]]);
  assert.deepEqual(holds(hold, { op: "cursor", cursor: "4" }), [["Held", "x@m"]], "the start entry is no stop");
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
