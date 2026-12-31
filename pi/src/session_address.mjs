// What a Pi session tells the hub about itself, and which saved records belong to the address that the hub gives.
// The hub alone decides who has an address.
import { createHash, randomUUID } from "node:crypto";
import { realpathSync } from "node:fs";
import os from "node:os";
import path from "node:path";

/** One window of a session is one process. A reload keeps the name, so the hub gives the same address again. */
export const WINDOW = (globalThis[Symbol.for("postbox.window")] ??= randomUUID());

/** A copied file has the same session ID, but it is another session. The hub does not see the path. */
export function sessionKey(sessionId, file) {
  let place = "";
  if (file) {
    place = path.resolve(file);
    try {
      place = path.join(realpathSync(path.dirname(place)), path.basename(place));
    } catch (err) {
      if (err.code !== "ENOENT") throw err; // Pi makes the folder with the first prompt.
    }
  }
  return createHash("sha256").update([sessionId, place, os.hostname()].join("\0")).digest("hex");
}

const isInbox = (d) => d.op === "add" && d.auto === true && typeof d.target?.peer === "string";

/**
 * The saved records of a session, each with the address `at` that it belongs to: two windows of a session
 * write in one file. Before that rule, the records of a branch belonged to the last address on it.
 * @param {unknown[]} entries The whole file. @param {unknown[]} branch The active branch.
 */
export function readRecords(entries, branch, type, sessionId) {
  const own = (e) => e?.type === "custom" && e.customType === type && e.data?.sessionId === sessionId;
  const active = new Set(branch.filter(own));
  const old = [...active].map((e) => e.data).findLast((d) => d.at === undefined && isInbox(d))?.target.peer;
  return entries.filter((e) => own(e) && (e.data.at !== undefined || active.has(e)))
    .map((e) => (e.data.at === undefined ? { ...e, data: { ...e.data, at: old } } : e));
}

/** The addresses that this session had, the latest first. */
export function savedAddresses(records, key) {
  const had = records.map((e) => e.data).filter((d) => isInbox(d) && (d.session ?? key) === key);
  return [...new Set(had.map((d) => d.target.peer).reverse())];
}
