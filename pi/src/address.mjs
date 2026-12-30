// A session may take its own last address again only when every process that the session file
// records as a holder of that address before its own claim has stopped or is surely gone.
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync, readlinkSync } from "node:fs";

const INBOX_KEY = "auto-peer:";
const HOLDER_FIELDS = ["machine", "boot", "space", "pid", "start"];

/**
 * One process on one boot of one machine. `space` is the pid namespace.
 * @typedef {{ machine: string, boot: string, space: string, pid: number, start: string }} Holder
 * @typedef {{ phase: "Held" | "Stopped", peer: string, file: string | null, holder: Holder }} Hold
 * @typedef {{ phase: "Gone" } | { phase: "Unknown" } | { phase: "Running", start: string }} Probe
 */

function run(file, args) {
  // lstart is a local time in the language of the user. Fix both, or a move to another
  // time zone looks like another process.
  return execFileSync(file, args, {
    encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], env: { TZ: "UTC", LC_ALL: "C" },
  });
}

/** Fields 3 and 22 of /proc/<pid>/stat. The name in field 2 can contain spaces and brackets. */
export function parseProcStat(text) {
  const fields = (/.*\) (.*)/s.exec(text)?.[1] ?? "").split(" ");
  return { state: fields[0], start: fields[19] };
}

/** One line of `ps -o stat=,lstart=`. */
export function parsePsLine(text) {
  const [state, ...start] = text.trim().split(/\s+/);
  return { state, start: start.join(" ") };
}

/** @returns {Probe} */
export function probeProcess(pid) {
  try {
    process.kill(pid, 0);
  } catch (err) {
    if (err.code === "ESRCH") return { phase: "Gone" };
    if (err.code !== "EPERM") return { phase: "Unknown" };
  }
  let found;
  try {
    found = process.platform === "darwin"
      ? parsePsLine(run("/bin/ps", ["-o", "stat=,lstart=", "-p", String(pid)]))
      : parseProcStat(readFileSync(`/proc/${pid}/stat`, "utf8"));
  } catch {
    // It ended after the signal check, or the system hides it. The next start can ask again.
    return { phase: "Unknown" };
  }
  // A killed process stays as a zombie until its parent reads the exit code.
  if (/^[ZX]/.test(found.state)) return { phase: "Gone" };
  return found.start ? { phase: "Running", start: found.start } : { phase: "Unknown" };
}

/** An image that was not set up yet has no ID, or one that many machines share: "uninitialized" or zeros. */
export function parseMachineId(text) {
  return /^(?!0+$)[0-9a-f]{32}$/.exec(text.trim())?.[0];
}

/** Identify this process. Throws when the system cannot give each part. @returns {Holder} */
export function currentHolder() {
  let machine, boot, space;
  if (process.platform === "linux") {
    machine = parseMachineId(readFileSync("/etc/machine-id", "utf8"));
    boot = readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim();
    space = readlinkSync("/proc/self/ns/pid");
  } else if (process.platform === "darwin") {
    machine = /"IOPlatformUUID" = "([^"]+)"/.exec(run("/usr/sbin/ioreg", ["-rd1", "-c", "IOPlatformExpertDevice"]))?.[1];
    boot = run("/usr/sbin/sysctl", ["-n", "kern.bootsessionuuid"]).trim();
    space = "darwin";
  }
  const self = probeProcess(process.pid);
  if (!machine || !boot || !space || self.phase !== "Running") {
    throw new Error(`Postbox cannot identify this process on ${process.platform}.`);
  }
  // The machine ID is private to the machine, and people share session files.
  machine = createHash("sha256").update(`postbox:${machine}`).digest("hex").slice(0, 32);
  return { machine, boot, space, pid: process.pid, start: self.start };
}

function validHolder(h) {
  return Boolean(h) && Number.isSafeInteger(h.pid) && h.pid > 0 &&
    HOLDER_FIELDS.every((f) => f === "pid" || (typeof h[f] === "string" && h[f].length > 0));
}

/**
 * @param {Holder} holder @param {Holder} self @param {(pid: number) => Probe} probe
 * @returns {"Dead" | "Alive" | "Unknown"} Only "Dead" is a sure answer that frees the address.
 */
export function holderPhase(holder, self, probe = probeProcess) {
  if (holder.machine !== self.machine) return "Unknown";
  if (holder.boot !== self.boot) return "Dead";
  if (holder.space !== self.space) return "Unknown";
  const found = probe(holder.pid);
  if (found.phase === "Gone") return "Dead";
  if (found.phase !== "Running") return "Unknown";
  return found.start === holder.start ? "Alive" : "Dead";
}

const holderKey = (holder) => JSON.stringify(HOLDER_FIELDS.map((f) => holder[f]));

/** The only transition of address holds and of the last inbox position of each address. */
function transitionHolds({ holds, seen }, d) {
  const advance = (key, seq) => seen.set(key, Math.max(seen.get(key) ?? 0, seq));
  switch (d.op) {
    case "hold": {
      if (!validHolder(d.holder) || typeof d.peer !== "string" || !d.peer) return;
      const key = holderKey(d.holder);
      holds.delete(key); // A new claim goes to the end: the first claim in the file wins.
      holds.set(key, { phase: "Held", peer: d.peer, file: d.file ?? null, holder: d.holder });
      return;
    }
    case "cursor": {
      if (d.peer && /^\d+$/.test(d.cursor)) advance(INBOX_KEY + d.peer, Number(d.cursor));
      if (!validHolder(d.holder)) {
        // A version without holds ran this session. It can have any address that was free.
        for (const [key, hold] of holds) if (hold.phase === "Stopped") holds.delete(key);
        return;
      }
      // The entry of a stop names the peer. The one of a start does not.
      const hold = holds.get(holderKey(d.holder));
      if (hold && d.peer) hold.phase = "Stopped";
      return;
    }
    case "add":
      if (d.auto === true && Number.isSafeInteger(d.since)) seen.set(d.key, d.since);
      return;
    case "pending":
    case "consume":
      if (typeof d.key === "string" && d.key.startsWith(INBOX_KEY) && Number.isSafeInteger(d.seq)) advance(d.key, d.seq);
      return;
    case "reset":
      if (!Number.isSafeInteger(d.head)) return;
      for (const [key, seq] of seen) seen.set(key, Math.min(seq, d.head));
      return;
  }
}

/** Fold ledger records of one session. Pure. */
export function foldHolds(records) {
  /** @type {{ holds: Map<string, Hold>, seen: Map<string, number> }} */
  const state = { holds: new Map(), seen: new Map() };
  for (const d of records) transitionHolds(state, d);
  return state;
}

/**
 * Take the last address of this session again, or return null.
 *
 * Two processes can read the file before either one writes. So claim first, then read the file
 * again. Only a claim that is in the file wins, and only when each earlier holder let go.
 *
 * @param {{
 *   branch: object[], all: object[], file: string | null, self: Holder, probe?: (pid: number) => Probe,
 *   released: string | null, claim: (peer: string) => boolean, reread: () => object[],
 * }} input `branch` and `all` are ledger records of this session: the active branch and the whole file.
 *   `released` is the address of a clean stop that nobody used since then, as the hub shows. It counts
 *   only for a version that wrote no holds.
 * @returns {{ peer: string, since: number | null } | null} `since` is null before the first contact with a hub.
 */
export function reclaimAddress({ branch, all, file, self, probe, released, claim, reread }) {
  const lastHold = (records) => [...foldHolds(records).holds.values()].at(-1);
  // Prefer the active branch: a second process leaves its own holds on another branch.
  const last = lastHold(branch) ?? lastHold(all);
  // A copied file names its original here. The two cannot see each other's claims.
  const peer = !last ? released : last.file === file ? last.peer : null;
  if (!peer || !claim(peer)) return null;
  const { holds, seen } = foldHolds(reread());
  const own = holds.get(holderKey(self));
  for (const hold of holds.values()) {
    if (hold === own) return hold.phase === "Held" && hold.peer === peer ? { peer, since: seen.get(INBOX_KEY + peer) ?? null } : null;
    if (hold.peer !== peer) continue;
    // An address does not leave its machine: a copy of the file does not show a later start there.
    const stopped = hold.phase === "Stopped" && hold.holder.machine === self.machine;
    if (!stopped && holderPhase(hold.holder, self, probe) !== "Dead") return null;
  }
  return null; // The claim did not reach the file.
}
