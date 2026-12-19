/**
 * How a peer's name reads. Three names exist for one session:
 *
 * - address (`pi-dev-de74@host`): routing only, shown in detail views.
 * - handle (`dev-33`): unique and permanent once used; mentions and handoffs.
 * - label (`postbox-dev`): the live session or tab name; it follows renames.
 *
 * A label shows alone only when no other online peer has the same label or
 * handle and the label cannot read as the owner or the hub. Otherwise it
 * shows as `label · handle`. A label never grants authority: only a verified
 * human event reads as the owner, and the renderers decide that before this.
 */
import { agentName, flatText } from "./render_text.mjs";

/** Words a label may hold but must never show alone. Same list as the hub's handle guard. */
export const RESERVED_LABELS = new Set([
  "owner", "you", "human", "admin", "system", "postbox", "all", "any", "everyone", "anonymous", "unknown",
]);
const LABEL = /^[a-z0-9._+-]{1,64}$/;
const SEPARATOR = " · ";

/** A label as a lowercase slug, or null when it is not one. */
export function cleanLabel(raw) {
  if (typeof raw !== "string") return null;
  const text = raw.trim().toLowerCase();
  return LABEL.test(text) && /[a-z0-9]/.test(text) ? text : null;
}

function cleanHandle(raw) {
  const text = flatText(raw);
  return text && agentName(text) === text ? text : null;
}

function shortAddress(raw) {
  const text = flatText(raw);
  const sep = text.lastIndexOf("::");
  const tail = sep >= 0 && text.slice(sep + 2) ? text.slice(sep + 2) : text;
  return tail && agentName(tail) === tail ? tail : null;
}

function isOnline(peer) {
  return peer && typeof peer === "object" && peer.status === "online";
}

// Handles are unique, so an equal handle is the same peer. An event can name
// the peer as a principal (`agent-server::a@h`), so compare the short form too.
function samePeer(peer, me) {
  const handle = cleanHandle(me.handle);
  if (handle && cleanHandle(peer.handle) === handle) return true;
  if (!me.address || typeof peer.address !== "string") return false;
  return peer.address === me.address || peer.address === shortAddress(me.address);
}

/**
 * The name a renderer shows for one peer.
 *
 * A clash is another online peer with the same label, or any other known peer
 * (online or not) whose handle is the label: a label must not pass for a
 * handle that old posts carry. With no peer list yet (null), every label
 * shows with its handle.
 * @param {{ address?: unknown, handle?: unknown, label?: unknown }} me
 * @param {unknown[] | null} [peers] The current peer list, or null while it loads.
 */
export function peerDisplayName(me, peers = []) {
  const who = me && typeof me === "object" ? me : {};
  const label = cleanLabel(who.label);
  const handle = cleanHandle(who.handle);
  const address = shortAddress(who.address);
  if (!label) return handle ?? address ?? "unknown";
  const known = Array.isArray(peers);
  const list = known ? peers : [];
  const self = { address: typeof who.address === "string" ? who.address : null, handle: who.handle };
  const clash = !known || list.some((p) => p && typeof p === "object" && !samePeer(p, self) &&
    ((isOnline(p) && cleanLabel(p.label) === label) || cleanLabel(p.handle) === label));
  const reserved = RESERVED_LABELS.has(label);
  // A handle is unique, so a label equal to its own handle needs no suffix.
  if (!reserved && (!clash || handle?.toLowerCase() === label)) return label;
  const second = handle && handle.toLowerCase() !== label ? handle : address && address.toLowerCase() !== label ? address : "agent";
  return `${label}${SEPARATOR}${second}`;
}

/**
 * A display name cut to `max` columns. The cut takes the label part, so a
 * `label · handle` name keeps its handle and two clashing peers stay apart.
 */
export function fitDisplayName(name, max) {
  const text = String(name ?? "");
  if (text.length <= max) return text;
  const at = text.lastIndexOf(SEPARATOR);
  const tail = at >= 0 ? text.slice(at) : "";
  const room = max - tail.length - 1;
  if (!tail || room < 1) return `${text.slice(0, Math.max(0, max - 1))}…`;
  return `${text.slice(0, room)}…${tail}`;
}

function findPeer(peers, address, handle) {
  if (!Array.isArray(peers)) return null;
  return peers.find((p) => p && typeof p === "object" && (
    (address && p.address === address) || (handle && cleanHandle(p.handle) === handle))) ?? null;
}

/**
 * The sender of a hub event. An older event has no label: it takes the live
 * label of the same peer from the list, if that peer is there.
 * @param {Record<string, unknown>} ev
 * @param {unknown[]} [peers]
 */
export function eventSender(ev, peers = []) {
  const e = ev && typeof ev === "object" ? ev : {};
  const address = flatText(e.from ?? e.actor ?? e.principal_id) || null;
  const handle = cleanHandle(e.from_handle) ?? cleanHandle(e.actor_handle) ?? null;
  const label = cleanLabel(e.from_label) ?? cleanLabel(e.actor_label);
  if (label) return { address, handle, label };
  // A tool result may name the peer by its handle where the address goes.
  const known = findPeer(peers, address, handle ?? cleanHandle(address));
  return { address, handle: handle ?? (known ? cleanHandle(known.handle) : null), label: known ? cleanLabel(known.label) : null };
}

/**
 * A thread post's author: the stored handle, with the live label of the
 * online peer that holds it now.
 */
export function senderForHandle(handle, author, peers = []) {
  const h = cleanHandle(handle);
  const known = h ? findPeer(peers, null, h) : null;
  return { address: flatText(author) || null, handle: h, label: known ? cleanLabel(known.label) : null };
}

/**
 * The sender for model-facing text: the handle first, because the model
 * addresses peers by it, then the label in quotes as a description only.
 */
export function modelSenderText(me) {
  const who = me && typeof me === "object" ? me : {};
  const handle = cleanHandle(who.handle);
  const raw = cleanLabel(who.label);
  // A reserved label (owner, human, postbox, ...) tells the model nothing and could mislead it.
  const label = raw && !RESERVED_LABELS.has(raw) ? raw : null;
  const base = handle ?? shortAddress(who.address) ?? "unknown";
  return label && label !== base.toLowerCase() ? `${base} (label "${label}")` : base;
}
