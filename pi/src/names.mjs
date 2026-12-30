/**
 * Who an agent means by a plain name, and the names that are near a wrong one.
 *
 * A session has an address (`pi-dev-0164@op`), a short name (its first part), a permanent handle (`dev-33`) and a
 * label that follows its tab (`mira`). Each of them works, in the order that the hub uses for a wake. The machine is
 * optional, and a part of its name is enough: `mira@mac`.
 */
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

/** The name that reaches this session and no other one. */
export const sessionName = (session) => session.handle ?? session.address;

/** One session in a list: the name to use, then what tells it apart. */
export function sessionLine(session) {
  const facts = [session.label, session.status, session.folder, session.machine].filter((fact) => fact && fact !== sessionName(session));
  return `${sessionName(session)}${facts.length ? ` (${[...new Set(facts)].join(", ")})` : ""}`;
}

const TIERS = [(s) => s.name, (s) => s.handle, (s) => s.label];
/** `Sally@desk` and `sally@desk` are two sessions. So another case counts only when nothing is exactly equal. */
function named(sessions, nameOf, wanted) {
  const same = sessions.filter((s) => nameOf(s) !== null && lower(nameOf(s)) === lower(wanted));
  const exact = same.filter((s) => nameOf(s) === wanted);
  return exact.length ? exact : same;
}

/** A session that ended keeps its names for some minutes. They must not hide the session that runs now. */
function findIn(sessions, wanted) {
  const byAddress = named(sessions, (s) => s.address, wanted);
  if (byAddress.length) return byAddress;
  const at = wanted.lastIndexOf("@");
  const name = at > 0 ? wanted.slice(0, at) : wanted;
  const machine = at > 0 ? lower(wanted.slice(at + 1)) : "";
  const same = sessions.filter((s) => lower(s.machine) === machine);
  const here = !machine ? sessions : same.length ? same : sessions.filter((s) => lower(s.machine).includes(machine));
  for (const ended of [false, true]) {
    for (const tier of TIERS) {
      const found = named(here.filter((s) => (s.status === "offline") === ended), tier, name);
      if (found.length) return found;
    }
  }
  return [];
}

/**
 * @param {Session[]} sessions
 * @param {string} raw
 * @param {{ address?: string | null, handle?: string | null }} [me]
 * @returns {{ kind: "Found", session: Session } | { kind: "Several", sessions: Session[] } | { kind: "Yourself" } | { kind: "Unknown" }}
 */
export function findSession(sessions, raw, me = {}) {
  const wanted = raw.trim().replace(/^@/, "");
  if (!wanted) return { kind: "Unknown" };
  if (wanted === me.address || wanted === me.handle) return { kind: "Yourself" };
  const isMe = (s) => s.address === me.address || (s.handle !== null && s.handle === me.handle);
  const found = findIn(sessions.filter((s) => !isMe(s)), wanted);
  if (found.length === 1) return { kind: "Found", session: found[0] };
  if (found.length) return { kind: "Several", sessions: found };
  return { kind: findIn(sessions.filter(isMe), wanted).length ? "Yourself" : "Unknown" };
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

const ID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i;

/**
 * A thread or a page that the text names by its ID or its link, or null for another text.
 * @returns {{ kind: "Thread" | "Page" | "Any", id: string, rev?: number } | null}
 */
export function parseReference(raw) {
  const text = raw.trim();
  const id = ID.exec(text);
  if (!id || /\s/.test(text)) return null;
  const link = /^https?:|[/#]/.test(text);
  if (!link && id.index !== 0) return null;
  const before = text.slice(0, id.index);
  const kind = /\/a\/$|[?&]artifact=$/.test(before) ? "Page" : /thread[/=]$/.test(before) ? "Thread" : "Any";
  const rev = Number(/[?&]rev=(\d{1,9})\b/.exec(text)?.[1]);
  return { kind, id: lower(id[0]), ...(rev > 0 ? { rev } : {}) };
}
