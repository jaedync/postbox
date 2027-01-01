// What a Pi session tells the hub about itself, and which saved records belong to the address that the hub gives.
// The hub alone decides who has an address.
import { createHash, randomUUID } from "node:crypto";
import { readFileSync, realpathSync, statSync } from "node:fs";
import os from "node:os";
import path from "node:path";

/** One window of a session is one process. A reload keeps the name, so the hub gives the same address again. */
export const WINDOW = (globalThis[Symbol.for("postbox.window")] ??= randomUUID());

const hash = (...parts) => createHash("sha256").update(parts.join("\0")).digest("hex");

/** The first key of a session. A copied file has the same session ID, but another place. The hub does not see the path. */
export function sessionKey(sessionId, file) {
  const place = file ? path.join(realFolder(path.dirname(path.resolve(file))), path.basename(file)) : "";
  return hash(sessionId, place, os.hostname());
}

/**
 * A file that moves on its disk keeps its number and its birth, and a copy gets others. A number alone is not enough: the
 * disk uses it again. Null when nothing tells: Pi did not make the file yet, or the disk saves no birth.
 */
export function fileMark(file) {
  const stats = file ? statSync(file, { bigint: true, throwIfNoEntry: false }) : undefined;
  return stats?.birthtimeNs > 0n ? `${stats.ino}-${stats.birthtimeNs}` : null;
}

/**
 * The key of this session at the hub. The file says which key it had last, and where: at the same place, or in the same
 * file at another place or under another host name, it is still that session. Else nothing tells it from a copy. Then it
 * is the session that the file last had at this place, as after a copy to another machine and back, or a new one.
 * @returns {{ key: string, place: string, mark: string | null, left: Left | null }} `mark` is what the file has for this
 * place already.
 * @typedef {{ address: string, isSame: boolean }} Left The last address of another key in the file, which this session does
 * not go on with. With `isSame`, this very file had that key, before an earlier version made another one. Else it can be a copy.
 */
export function identify(records, sessionId, file) {
  const place = sessionKey(sessionId, file);
  const mark = fileMark(file);
  const keys = [...new Set(records.map(({ data }) => data.session).filter(Boolean).reverse())];
  const [last] = keys;
  if (!last) return { key: place, place, mark: null, left: null };
  // A version before this one saved no place. Its key says where the file was.
  const whereIs = (key) => records.findLast(({ data }) => data.op === "place" && data.session === key)?.data ?? { place: key, file: null };
  /** The records of a client from before the session keys do not say whose address they name. */
  const leaves = (key, isSame) => {
    const address = records.map(({ data }) => data.session === key && addressIn(data)).findLast(Boolean);
    return address ? { address, isSame } : null;
  };
  const was = whereIs(last);
  if (was.place === place) {
    // The version before this one saved no place, so after a move it made another key. That key has the latest questions.
    const first = mark === null || was.file !== null ? undefined : keys.find((key) => whereIs(key).file === mark);
    return { key: last, place, mark: was.file, left: first ? leaves(first, true) : null };
  }
  if (mark !== null && was.file === mark) return { key: last, place, mark: null, left: null };
  const left = leaves(last, false);
  const here = keys.find((key) => whereIs(key).place === place);
  if (here) return { key: here, place, mark: whereIs(here).file, left };
  // A copy can stand where the original was before it moved.
  return { key: keys.includes(place) ? hash(place, mark ?? randomUUID()) : place, place, mark: null, left };
}

/**
 * What the agent of this session must still hear about the address that the session left: a "place" says it, until "told".
 * @returns {Left | null}
 */
export function untold(records, key) {
  const { left } = records.findLast(({ data }) => (data.left || data.op === "told") && data.session === key)?.data ?? {};
  return typeof left?.address === "string" ? { address: left.address, isSame: left.isSame === true } : null;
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

/** The address that a record gives its session. After a left address, the "place" comes first and can be the only record. */
const addressIn = (d) => (isInbox(d) ? d.target.peer : d.left && d.at);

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
  const had = records.map((e) => e.data).filter((d) => (d.session ?? key) === key).map(addressIn);
  return [...new Set(had.filter(Boolean).reverse())];
}
