/**
 * What a text of an agent names, and the names that are near a wrong one.
 *
 * The form of a text decides its kind, and only one rule fits: an answer (`ask:<id>`), a thread or a page (its link or its
 * ID), the address of a session (`pi-dev-0164@op`), a channel (`#infra`), or the name of a session. A session has a
 * permanent handle (`dev-33`), a short name (the first part of its address) and a label that follows its tab (`mira`).
 */
import { isWirePeer } from "./client.mjs";
import { cleanLabel, RESERVED_LABELS } from "./peer_names.mjs";
import { agentName, flatText } from "./render_text.mjs";

const NEAR_LIMIT = 5;
const lower = (text) => text.toLowerCase();
const clean = (raw) => {
  const text = flatText(raw);
  return text && agentName(text) === text ? text : null;
};

/**
 * @typedef {{ address: string, name: string, machine: string, handle: string | null, label: string | null, status: string, folder: string }} Session
 * @param {any} peer A peer of the hub list, or of the local socket.
 * @returns {Session | null}
 */
export function toSession(peer) {
  if (!peer || typeof peer !== "object") return null;
  const joined = peer.name && peer.machine && !String(peer.name).includes("@") ? `${peer.name}@${peer.machine}` : peer.name ?? peer.id;
  const address = clean(peer.address ?? joined);
  if (!address) return null;
  const at = address.lastIndexOf("@");
  const label = cleanLabel(peer.label ?? peer.display_name);
  const status = flatText(peer.status);
  return {
    address,
    name: at > 0 ? address.slice(0, at) : address,
    machine: at > 0 ? address.slice(at + 1) : "",
    handle: clean(peer.handle),
    label: label && !RESERVED_LABELS.has(label) ? label : null,
    // A socket peer is "idle" until its first heartbeat: it is online.
    status: status === "idle" ? "online" : status,
    folder: flatText(String(peer.cwd ?? "").split("/").filter(Boolean).pop() ?? "").slice(0, 40),
  };
}

export class NameError extends Error {
  constructor(message) {
    super(message);
    this.name = "NameError";
    this.code = "unknown_name";
  }
}

const OWNER = /^(?:the )?(?:owner|human|user|operator)$/i;
const quote = (text) => `"${flatText(text).slice(0, 80)}"`;

/**
 * The one place that a text names. The first rule that fits is the only one, and none of them guesses.
 * @param {string} raw
 * @returns {{ kind: "Answer", id: string } | { kind: "Reference", of: "Thread" | "Page" | "Any", id: string, rev?: number, take?: true }
 *   | { kind: "Address", address: string } | { kind: "Channel", name: string } | { kind: "Owner" } | { kind: "Nowhere" } | { kind: "Name", name: string }}
 */
export function parseDestination(raw) {
  const text = raw.trim();
  const [, mark, rest] = /^(ask|take):\s*(.*)$/is.exec(text) ?? [];
  if (mark && lower(mark) === "ask") {
    if (!rest) throw new NameError('"ask:" needs the ID of the question that you answer');
    return { kind: "Answer", id: rest };
  }
  const reference = parseReference(rest ?? text);
  if (reference) return { ...reference, ...(mark && { take: true }) };
  if (mark) throw new NameError(`"take:" goes with the ID or the link of a thread, and ${quote(rest)} is none.`);
  if (/^https?:/i.test(text)) throw new NameError(`${quote(text)} is not the link of a thread or a page.`);
  if (text.lastIndexOf("@") > 0) {
    if (!isWirePeer(text)) throw new NameError(`${quote(text)} is not the address of a session.`);
    return { kind: "Address", address: text };
  }
  if (text.startsWith("#")) return { kind: "Channel", name: lower(text.slice(1)) };
  const name = text.replace(/^@/, "");
  if (!name) throw new NameError(`${quote(text)} is not a name.`);
  return OWNER.test(name) ? { kind: "Owner" } : lower(name) === "none" ? { kind: "Nowhere" } : { kind: "Name", name };
}

const ended = (session) => session.status === "offline";

/**
 * The name to write for a session: it reaches this session and no other one. That is its handle, which the hub gives to
 * one session only. A session that ended gives up its names, and a handle can look like another kind of place.
 * @param {Session} session
 * @param {readonly string[]} [taken] Names that reach somebody else here: the subagents of this session.
 */
export const sessionName = (session, taken = []) =>
  (session.handle && !ended(session) && !taken.includes(session.handle) && parseDestination(session.handle).kind === "Name" ? session.handle : session.address);

/** One session in a list: the name to use, then what tells it apart. */
export function sessionLine(session, taken) {
  const name = sessionName(session, taken);
  const facts = [name === session.address ? session.handle : null, session.label, session.status, session.folder, session.machine];
  const more = facts.filter((fact) => fact && fact !== name && !(fact === session.machine && name === session.address));
  return `${name}${more.length ? ` (${[...new Set(more)].join(", ")})` : ""}`;
}

/**
 * The sessions with this name: the one with the handle, else each one with the short name or the label. A session that
 * ended keeps its names for some minutes, and it must not hide the one that runs now. A label has no upper case.
 * @param {Session[]} sessions
 * @param {string} name
 */
export function findSessions(sessions, name) {
  const running = sessions.filter((s) => !ended(s));
  for (const some of [running, sessions.filter(ended)]) {
    for (const fits of [(s) => s.handle === name, (s) => s.name === name || s.label === lower(name)]) {
      const found = some.filter(fits);
      if (found.length) return found;
    }
  }
  return [];
}

/** Letters to add, drop, change or swap between two words. */
export function editDistance(a, b) {
  let before = [];
  let last = Array.from({ length: b.length + 1 }, (_, j) => j);
  for (let i = 1; i <= a.length; i += 1) {
    const row = [i];
    for (let j = 1; j <= b.length; j += 1) {
      row[j] = Math.min(last[j] + 1, row[j - 1] + 1, last[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
      if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) row[j] = Math.min(row[j], before[j - 2] + 1);
    }
    [before, last] = [last, row];
  }
  return last[b.length];
}

const words = (text) => text.split(/[^a-z0-9]+/).filter((word) => word.length > 2);

function distance(wanted, name) {
  if (wanted === name) return 0;
  const short = Math.min(wanted.length, name.length);
  if (short > 2 && (name.startsWith(wanted) || wanted.startsWith(name))) return 1;
  if (short > 2 && (name.includes(wanted) || wanted.includes(name))) return 2;
  const edits = editDistance(wanted, name);
  if (edits <= Math.max(1, Math.floor(Math.max(wanted.length, name.length) / 3))) return 1 + edits;
  const parts = new Set(words(name));
  return words(wanted).some((word) => parts.has(word)) ? 4 : Infinity;
}

/**
 * The texts of the candidates that are nearest to a wrong name, nearest first.
 * @param {string} raw
 * @param {Array<{ names: Array<string | null>, text: string | ((nearest: string) => string) }>} candidates
 */
export function nearNames(raw, candidates, limit = NEAR_LIMIT) {
  const wanted = lower(raw.trim().replace(/^[@#]/, "")).replace(/(.)@.*$/, "$1").slice(0, 80);
  return candidates
    .map(({ names, text }) => names.filter(Boolean).map((name) => ({ text, name, far: distance(wanted, lower(name).slice(0, 80)) }))
      .reduce((best, one) => (one.far < best.far ? one : best), { far: Infinity }))
    .filter(({ far }) => far < Infinity)
    .sort((a, b) => a.far - b.far)
    .slice(0, limit)
    .map(({ text, name }) => (typeof text === "function" ? text(name) : text));
}

const ID = "([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})(?![\\w-])";
const REFERENCES = /** @type {const} */ ([
  ["Any", new RegExp(`^${ID}(?:\\?rev=\\d{1,9})?$`, "i")],
  ["Page", new RegExp(`^https?://\\S*(?:/a/|[/?&]artifact[/=])${ID}\\S*$`, "i")],
  ["Thread", new RegExp(`^https?://\\S*(?:/t/|[/?&]thread[/=:])${ID}\\S*$`, "i")],
]);

/**
 * The thread or the page of a text that is only an ID or only a link, or null for another text.
 * @param {string} raw
 * @returns {{ kind: "Reference", of: "Any" | "Page" | "Thread", id: string, rev?: number } | null}
 */
export function parseReference(raw) {
  const text = raw.trim();
  const rev = Number(/[?&]rev=(\d{1,9})\b/.exec(text)?.[1]);
  for (const [of, form] of REFERENCES) {
    const id = form.exec(text)?.[1];
    if (id) return { kind: "Reference", of, id: lower(id), ...(rev > 0 && { rev }) };
  }
  return null;
}
