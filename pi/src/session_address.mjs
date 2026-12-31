// What a Pi session tells the hub about itself, and which saved records belong to the address that the hub gives.
// The hub alone decides who has an address.
import { createHash, randomUUID } from "node:crypto";
import { readFileSync, realpathSync } from "node:fs";
import os from "node:os";
import path from "node:path";

/** One window of a session is one process. A reload keeps the name, so the hub gives the same address again. */
export const WINDOW = (globalThis[Symbol.for("postbox.window")] ??= randomUUID());

/** A copied file has the same session ID, but it is another session. The hub does not see the path. */
export function sessionKey(sessionId, file) {
  const place = file ? path.join(realFolder(path.dirname(path.resolve(file))), path.basename(file)) : "";
  return createHash("sha256").update([sessionId, place, os.hostname()].join("\0")).digest("hex");
}

/** Pi makes the folder with the first prompt. The part that exists can already have links. */
function realFolder(folder) {
  try {
    return realpathSync(folder);
  } catch (err) {
    if (err.code !== "ENOENT") throw err;
    return path.join(realFolder(path.dirname(folder)), path.basename(folder));
  }
}

/**
 * The entries of Pi, with the entries of one type that other windows wrote in the file since Pi read it.
 * @param {string | null | undefined} file @param {Record<string, any>[]} known @param {string} type
 */
export function savedEntries(file, known, type) {
  let text;
  try {
    text = file ? readFileSync(file, "utf8") : "";
  } catch (err) {
    if (err.code !== "ENOENT") throw err; // Pi makes the file with the first prompt.
    text = "";
  }
  if (!text) return known;
  const byId = new Map(known.filter((e) => e.customType === type).map((e) => [e.id, e]));
  const entries = [];
  for (const line of text.split("\n")) {
    if (!line.includes(type)) continue;
    let entry;
    try {
      entry = JSON.parse(line);
    } catch (err) {
      if (err instanceof SyntaxError) continue; // A killed process can leave half a line.
      throw err;
    }
    if (entry.customType !== type) continue;
    entries.push(byId.get(entry.id) ?? entry);
    byId.delete(entry.id);
  }
  return [...entries, ...byId.values()];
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
    .map((e) => (e.data.at === undefined ? { ...e, data: { ...e.data, at: old ?? "", isOlder: true } } : e));
}

/**
 * The address of the records from before that rule, when no window with the rule had it after them. The hub cannot name
 * it as idle: the older client can still run, and it told the hub no session.
 */
export function olderAddress(records) {
  const last = records.findLastIndex(({ data }) => data.isOlder);
  if (last < 0) return [];
  const { at } = records[last].data;
  return records.slice(last + 1).some(({ data }) => data.at === at) ? [] : [at];
}

/** The addresses that this session had, the latest first. */
export function savedAddresses(records, key) {
  const had = records.map((e) => e.data).filter((d) => isInbox(d) && (d.session ?? key) === key);
  return [...new Set(had.map((d) => d.target.peer).reverse())];
}
