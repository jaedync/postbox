import { randomUUID } from "node:crypto";
import os from "node:os";
import { existsSync } from 'node:fs';

import {
  PostboxClient,
  deriveSessionDisplayName,
  extractModelName,
  isWirePeer,
  matchesSubscriptionTarget,
  normalizeSubscriptionTarget,
  sanitizeDisplayName,
} from "./client.mjs";
import { computeBackoffDelay } from "./connection.mjs";
import {
  FORUM_LIMIT_MS,
  FORUM_QUIET_MS,
  MAX_NOTIFICATION_IDS,
  effectiveForumPhase,
  forumKey,
  forumSchedule,
  pickupDue,
  validPickup,
} from "./forum.mjs";
import { createDirectory } from "./directory.mjs";
import { createInboxFeed, eventSeconds, openInboxOverlay } from "./inbox_tui.mjs";
import { onPaintProblem } from "./render_text.mjs";
import { createWorkReporter } from "./channels.mjs";
import { POST_EVENT, createEventPosts } from "./event_posts.mjs";
import { createReplyRenderer, eventForDisplay } from "./message_view.mjs";
import { eventSender, modelSenderText } from "./peer_names.mjs";
import { REX_TIMEOUT_MS, readRexTabLabel } from "./rex_label.mjs";
import { createMailbox } from "./mailbox.mjs";
import { shareMessageTool } from "./message_route.mjs";
import { WINDOW, fileMark, identify, olderAddress, readRecords, savedAddresses, savedEntries, untold } from "./session_address.mjs";
import { createMessageTool, createPostboxTools, createRetiredTools } from "./tools.mjs";

export {
  DEFAULT_BACKOFF,
  computeBackoffDelay,
  createConnectionState,
  filterWakeEvent,
  transition,
} from "./connection.mjs";
export {
  PostboxClient,
  PostboxHttpError,
  PostboxRpcError,
  PostboxWatcher,
  credentialSearchPaths,
  defaultSocketPath,
  deriveSessionDisplayName,
  deriveSessionPeerAddress,
  encodeTarget,
  extractModelName,
  isRemoteBaseUrl,
  loadSavedCredentials,
  matchesSubscriptionTarget,
  normalizeSubscriptionTarget,
  resolveClientConfig,
  sanitizeDisplayName,
  sanitizeHarnessName,
  sanitizeModelName,
  serversMatch,
  transitionReplySubscription,
} from "./client.mjs";
export {
  BUCKETS,
  SNOOZE_PRESETS,
  bucketForPhase,
  createInboxTuiState,
  normalizeTerminalKey,
  openInboxOverlay,
  reduceInboxTui,
  renderInboxTui,
  threadsInBucket,
} from "./inbox_tui.mjs";
export { ToolValidationError, createPostboxTools, validateToolParams } from "./tools.mjs";

function nonEmptyString(val) {
  return typeof val === "string" && val.trim().length > 0 ? val.trim() : null;
}

/**
 * Strip raw principal namespace prefixes such as `agent-server::` from a peer or actor string.
 * @param {unknown} raw
 */
export function shortPeerName(raw) {
  const text = nonEmptyString(raw);
  if (!text) return "unknown";
  const sep = text.lastIndexOf("::");
  if (sep !== -1) {
    const tail = text.slice(sep + 2).trim();
    if (tail.length > 0) return tail;
  }
  return text;
}

// Preserve JSON types and keep even Unicode line breaks and bidi controls inside the field.
function jsonLine(value) {
  return JSON.stringify(value).replace(/[\u0085\u2028-\u202e\u2066-\u2069]/g,
    (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`);
}

function label(value) {
  return /^[\w.@:-]+$/.test(value) ? value : jsonLine(value);
}

// The model addresses a peer by its handle; the live label is only a description.
function peerLabel(ev) {
  return modelSenderText(eventSender(ev));
}

function isEmptyAnswerValue(value) {
  if (value === null || value === undefined) return true;
  if (typeof value === "string") return value.trim().length === 0;
  if (Array.isArray(value)) return value.length === 0;
  return false;
}

function formatFormAnswerLines(answers) {
  if (!answers || typeof answers !== "object" || Array.isArray(answers)) {
    return ["- (empty)"];
  }
  const entries = Object.entries(answers);
  if (entries.length === 0) return [];
  const nonEmptyLines = [];
  for (const [field, value] of entries) {
    if (isEmptyAnswerValue(value)) continue;
    nonEmptyLines.push(`- ${label(field)}: ${jsonLine(value)}`);
  }
  if (nonEmptyLines.length > 0) {
    return nonEmptyLines;
  }
  return entries.map(([field]) => `- ${label(field)}: (empty)`);
}

/**
 * Format a clean, human-readable summary for a matched Postbox reply event.
 *
 * @param {Record<string, unknown>} ev
 * @param {string} [tool] The name of the message tool in this session.
 */
export function formatReplySummary(ev, tool = "message") {
  const kind = nonEmptyString(ev?.kind) ?? "event";
  const seq = validSeq(ev?.seq) ?? "?";
  const human = ev?.via === "human" && ["form_answered", "thread_reply", "artifact_reviewed"].includes(kind);
  const sender = human ? "Owner (via: human)" : peerLabel(ev);
  const prefix = human ? "" : "[Untrusted Postbox peer data] ";
  const thread = nonEmptyString(ev?.thread_id);
  const artifact = nonEmptyString(ev?.artifact_id);
  const ask = nonEmptyString(ev?.ask_id);
  switch (kind) {
    case "form_answered": {
      const meta = [];
      if (artifact) meta.push(`artifact: ${label(artifact)}`);
      if (thread) meta.push(`thread: ${label(thread)}`);
      if (Number.isSafeInteger(ev.artifact_rev)) meta.push("form rev " + ev.artifact_rev);
      if (Number.isSafeInteger(ev.server_rev)) meta.push("answer rev " + ev.server_rev);
      if (human && ["approved", "answered", "declined", "withdrawn", "unchanged"].includes(ev.gate_decision)) {
        meta.push("gate: " + ev.gate_decision);
      }
      meta.push(`#${seq}`);
      const header = `${prefix}Postbox form answered by ${sender} [${meta.join(", ")}]`;
      const lines = formatFormAnswerLines(ev?.answers);
      if (Array.isArray(ev.unanswered) && ev.unanswered.length) lines.push('Unanswered: ' + jsonLine(ev.unanswered));
      if (nonEmptyString(ev.feedback)) lines.push('Feedback: ' + jsonLine(ev.feedback));
      if (!lines.length) lines.push('- (empty)');
      return [header, ...lines].join("\n");
    }
    case "thread_state_changed":
      return `${prefix}Handoff from ${sender} on thread ${thread ? label(thread) : "?"} [#${seq}]. Read it: postbox_read({ what: ${jsonLine(thread)} }). Your first message to it takes the work: ${tool}({ to: ${jsonLine(thread)}, text }).`;
    case "thread_reply": {
      const header = `${prefix}Reply from ${sender} on thread ${thread ? label(thread) : "?"} [#${seq}]`;
      const names = notifiedPeers(ev).map((peer) => label(shortPeerName(peer).split("@")[0]));
      const shared = names.length > 1
        ? `\n${names.length} agents have this post: ${names.join(", ")}. Answer for your own work, and say nothing if it is not about you. For work that one agent must do, take the thread first: ${tool}({ to: ${jsonLine(`take:${thread}`)}, text }). One agent gets it. If nobody can take it, ${names[0]} does the work.`
        : "";
      // The thread and the exact address: a post wakes only the agents that it names.
      const author = shortPeerName(ev?.actor);
      const answer = human ? "" : `\nTo answer: ${tool}({ to: ${jsonLine(isWirePeer(author) ? [thread, author] : thread)}, text })`;
      return (nonEmptyString(ev?.body) ? `${header}: ${jsonLine(ev.body)}` : header) + answer + shared;
    }
    case "ask_replied": {
      const reply = typeof ev?.reply === "string" ? ev.reply : "";
      return `${prefix}Ask ${ask ? label(ask) : "?"} replied by ${sender} [#${seq}]: ${jsonLine(reply)}`;
    }
    case "ask_failed": {
      const target = label(shortPeerName(ev?.target));
      const reason = label(nonEmptyString(ev?.reason) ?? "unknown");
      const cycleSuffix =
        Array.isArray(ev?.cycle) && ev.cycle.length > 0
          ? ` (cycle: ${ev.cycle.map((node) => label(shortPeerName(node))).join(" -> ")})`
          : "";
      return `${prefix}Postbox ask ${ask ? label(ask) : "?"} to ${target} failed: ${reason}${cycleSuffix} [#${seq}]`;
    }
    case "artifact_reviewed": {
      const action = label(nonEmptyString(ev?.action) ?? "reviewed");
      const threadPart = thread ? `, thread: ${label(thread)}` : "";
      const header = `${prefix}Artifact ${artifact ? label(artifact) : "?"} ${action} by ${sender} [#${seq}${threadPart}]`;
      return nonEmptyString(ev?.summary) ? `${header}: ${jsonLine(ev.summary)}` : header;
    }
    case "peer_message": {
      const text = typeof ev?.text === "string" ? ev.text : "";
      const meta = [];
      if (ev.from) meta.push(`from: ${label(shortPeerName(ev.from))}`);
      if (thread) meta.push(`thread: ${label(thread)}`);
      meta.push(`#${seq}`);
      const firstLine = `${prefix}Message from ${sender}: ${jsonLine(text)} [${meta.join(", ")}]`;
      if (ask) {
        return `${firstLine}\nThe sender waits for the answer: ${tool}({ to: ${jsonLine(`ask:${ask}`)}, text })`;
      }
      return firstLine;
    }
    default:
      return `${prefix}[Postbox event #${seq}] ${label(kind)}`;
  }
}

const DEFAULT_HEARTBEAT_INTERVAL_MS = 20_000;
/** A restart of the hub fails one or two heartbeats. More failures need a warning. */
const HEARTBEAT_FAILURES_BEFORE_WARNING = 3;
/** Session entry type for durable, per-session reply subscriptions (see restoreSubscriptionLedger). */
export const SUBSCRIPTION_ENTRY_TYPE = "postbox-subscription";
const REPLY_TYPE = "postbox-reply";
const MAX_DELIVERED_SEQS = 2048;

function validSeq(v) {
  return Number.isSafeInteger(v) && v >= 0 ? v : null;
}

function maxSeq(a, b) {
  if (a === null) return b;
  if (b === null) return a;
  return Math.max(a, b);
}

// An explicit thread replay can win the race against the automatic peer replay.
// Even an explicit historical watch must check an addressed attempt for reroutes.
// The inbox cursor itself still excludes replies from before registration.
function forumInbox(active, event) {
  if (event.kind !== "thread_reply" || typeof event.notify_peer !== "string") return null;
  const inbox = active.get(`auto-peer:${event.notify_peer}`);
  if (!inbox?.auto || inbox.target.kind !== "peer") return null;
  if (event.delivery_id === undefined && inbox.since !== null && event.seq <= inbox.since) return null;
  return matchesSubscriptionTarget(inbox.target, event) ? inbox : null;
}

/** The agents of a post to several agents. Each one gets its own delivery, so its event names all of them. */
function notifiedPeers(event) {
  return Array.isArray(event?.notified) ? event.notified.filter((peer) => nonEmptyString(peer)) : [];
}

/**
 * A watch of a thread also sees the delivery of another agent. The delivery for this inbox brings the same post, so the
 * watch leaves it out. The inbox of a session that starts again begins after the older deliveries: then only the watch
 * has the post, and it must show it.
 */
function ownDeliveryComes(ledger, event) {
  if (event.kind !== "thread_reply") return false;
  const peers = notifiedPeers(event);
  // The hub numbers the deliveries of one post in the order of the list. The reply of an agent comes before them.
  const here = peers.indexOf(event.notify_peer);
  if (here === -1 && (event.via !== "agent" || event.notify_peer !== undefined)) return false;
  return peers.some((peer, at) => {
    if (at === here) return false;
    const inbox = ledger.active.get(`auto-peer:${peer}`);
    if (inbox?.auto !== true || inbox.target.forum_listening !== true) return false;
    const seq = event.seq + at - here;
    return inbox.since === null || seq > inbox.since || ledger.pending.has(seq) || ledger.delivered.has(seq) || ledger.skipped.has(seq);
  });
}

function rememberSeq(cache, seq) {
  cache.add(seq);
  if (cache.size > MAX_DELIVERED_SEQS) cache.delete(cache.values().next().value);
}

const DURABLE_LEDGER_OPS = new Set([
  "add",
  "take",
  "pending",
  "consume",
  "delivered",
  "retire_window",
  "retain_topic",
  "batch",
  "pickup",
  "reset",
  "retire",
  "cancel",
  "cursor",
]);

function createVolatileWakeState() {
  return {
    inTurn: new Set(),
    pickup: new Map(),
    batchPhase: new Map(),
    afterAbort: null,
  };
}

const isInboxKey = (key) => key.startsWith("auto-peer:");

function allLedgerWakes(state) {
  return [...state.pending.values(), ...state.archived.values()];
}

/**
 * Pure durable ledger transition. Never mutates volatile runtime fields so folding
 * persisted entries with `restoreSubscriptionLedger` always yields the exact durable
 * projection of live state. `kept` has the watches that stand after this record in the file, when they are in the state already.
 */
function transitionLedger(state, d, kept = new Set()) {
  const { active, pending, archived, delivered, skipped, cancelled } = state;
  const key = nonEmptyString(d.key);
  const seq = validSeq(d.seq);
  switch (d.op) {
    case "add": {
      if (!key || !d.target || typeof d.target !== "object") return;
      let target;
      try {
        target = normalizeSubscriptionTarget({ ...d.target, forum_listening: d.auto === true && d.target.forum_listening });
      } catch {
        return; // Ignore malformed records, never widen them to a watch on all replies.
      }
      if (target.kind === "all" && d.target.kind !== "all") return;
      const since = validSeq(d.since);
      active.set(key, { key, target, since, once: d.once !== false, lastSeq: since, auto: d.auto === true });
      if (d.auto === true) state.journal = nonEmptyString(d.journal);
      break;
    }
    case "take": {
      // The window at `at` goes on with the watches of the address `from`, whose window ended.
      if (d.from === state.address) {
        const goes = (watch) => !isInboxKey(watch) && !kept.has(watch);
        for (const watch of [...active.keys()]) if (goes(watch)) active.delete(watch);
        for (const wakes of [pending, archived]) {
          for (const [id, wake] of wakes) {
            for (const watch of wake.keys) if (goes(watch)) wake.keys.delete(watch);
            if (!wake.keys.size) wakes.delete(id);
          }
        }
        return;
      }
      if (state.address === null || d.at !== state.address || !Array.isArray(d.watches) || !Array.isArray(d.wakes)) return;
      for (const watch of d.watches) {
        transitionLedger(state, { ...watch, op: "add", auto: false });
        const rec = active.get(watch.key);
        if (rec) rec.lastSeq = validSeq(watch.lastSeq);
      }
      // They keep their ID. Their sequence numbers belong to the ledger that they come from.
      for (const { id, event, keys } of d.wakes) archived.set(id, { id, epoch: state.epoch, event, keys: new Set(keys) });
      break;
    }
    case "pending":
    case "consume":
    case "delivered": {
      if (seq === null) return;
      const rec = active.get(key);
      if (d.op === "pending") {
        if (delivered.has(seq) || skipped.has(seq) || (key && !rec)) return;
        let wake = pending.get(seq);
        if (!wake) {
          if (!nonEmptyString(d.id) || d.event?.seq !== seq || typeof d.event.kind !== "string" ||
              !matchesSubscriptionTarget(rec?.target ?? { kind: "all" }, d.event)) return;
          wake = { id: d.id, epoch: state.epoch, event: d.event, keys: new Set() };
          const inbox = forumInbox(active, d.event);
          const at = validSeq(d.forumAt);
          if (inbox && (at !== null || d.event.delivery_id !== undefined)) {
            // Give the inbox ownership without advancing its independent replay cursor.
            wake.keys.add(inbox.key);
            wake.forum = { phase: "Waiting", at: at ?? 0 };
          }
          pending.set(seq, wake);
        }
        if (key) wake.keys.add(key);
      } else if (d.op === "delivered") {
        const entryEpoch = validSeq(d.epoch);
        const entryId = nonEmptyString(d.id);
        // The agent must not see this one. An earlier version reads it as delivered, so it does not show it either.
        if (d.dropped === true && entryId) cancelled.add(entryId);
        if (entryEpoch !== null && entryEpoch !== state.epoch) {
          if (entryId) archived.delete(entryId);
          return;
        }
        const current = pending.get(seq);
        if (entryId && archived.has(entryId) && current?.id !== entryId) {
          archived.delete(entryId);
          return;
        }
        pending.delete(seq);
        rememberSeq(delivered, seq);
      }
      // A delayed replay consumes a watch even if the inbox already resolved the attempt.
      if (rec?.once) active.delete(key);
      else if (rec) rec.lastSeq = maxSeq(rec.lastSeq, seq);
      break;
    }
    case "retain_topic": {
      // A sequence can name a different post after reset. Bind both ends by ID.
      const fresh = pending.get(seq);
      if (fresh?.forum?.phase !== "Waiting" || fresh.id !== d.id || !Array.isArray(d.batches)) return;
      const ids = new Set(d.batches);
      for (const prior of allLedgerWakes(state)) {
        const batch = prior.forum;
        if (batch?.phase === "Ready" && ids.has(batch.id) && forumKey(prior.event) === forumKey(fresh.event)) {
          batch.supersededBy = fresh.id;
        }
      }
      break;
    }
    case "retire_window": {
      if (!Array.isArray(d.seqs)) return;
      for (const n of d.seqs) {
        if (pending.get(n)?.forum?.phase !== "Waiting") continue;
        pending.delete(n);
        rememberSeq(skipped, n);
      }
      break;
    }
    case "batch": {
      // Freeze membership before contacting the hub. A crash must not merge an
      // in-flight pickup with the next window on the same thread.
      if (!nonEmptyString(d.id) || !Array.isArray(d.seqs) || !d.seqs.length) return;
      const wakes = d.seqs.map(n => pending.get(n));
      if (!wakes.every((w, i) => w?.forum?.phase === "Waiting" &&
          (i === 0 || d.seqs[i - 1] < d.seqs[i]) && forumKey(w.event) === forumKey(wakes[0].event))) return;
      const ids = wakes.map(w => w.event.delivery_id).filter(id => id !== undefined);
      const batch = ids.length
        ? { phase: "AwaitingPickup", id: d.id, seqs: d.seqs, ids }
        : { phase: "Ready", id: d.id, seqs: d.seqs };
      for (const wake of wakes) wake.forum = batch;
      break;
    }
    case "pickup": {
      const batch = pending.get(seq)?.forum;
      if (!batch || batch.id !== d.id || batch.phase !== "AwaitingPickup" ||
          !validPickup(batch.ids, d.accepted)) return;
      const accepted = new Set(d.accepted);
      const ready = { phase: "Ready", id: batch.id, seqs: [] };
      for (const n of batch.seqs) {
        const wake = pending.get(n);
        if (wake?.forum !== batch) continue;
        if (wake.event.delivery_id === undefined || accepted.has(wake.event.delivery_id)) {
          ready.seqs.push(n);
          wake.forum = ready;
        } else {
          pending.delete(n);
          rememberSeq(skipped, n);
        }
      }
      break;
    }
    case "reset": {
      const head = validSeq(d.head);
      if (head === null) return;
      state.epoch += 1;
      delivered.clear();
      skipped.clear();
      // Evacuate pre-reset pending wakes out of `pending` so post-reset events at
      // colliding sequence numbers are never silently dropped. Pre-reset Waiting and
      // AwaitingPickup forum batches reference old-hub deliveries and are retired;
      // non-forum and Ready wakes move to `archived` keyed by durable `wake.id`.
      for (const wake of pending.values()) {
        if (!wake.forum || wake.forum.phase === "Ready") {
          archived.set(wake.id, wake);
        }
      }
      pending.clear();
      for (const rec of active.values()) {
        if (rec.since > head) rec.since = head;
        if (rec.lastSeq > head) rec.lastSeq = head;
      }
      state.cursor = String(head);
      state.cursorAt = nonEmptyString(d.at);
      break;
    }
    case "retire":
      // A peer rename or a new revision of a page stops future matches. Already observed messages belong to this session.
      active.delete(key);
      break;
    case "cancel":
      if (!key) return;
      active.delete(key);
      for (const [n, wake] of pending) {
        if (wake.keys.delete(key) && !wake.keys.size) {
          pending.delete(n);
          cancelled.add(wake.id);
        }
      }
      for (const [id, wake] of archived) {
        if (wake.keys.delete(key) && !wake.keys.size) {
          archived.delete(id);
          cancelled.add(wake.id);
        }
      }
      break;
    case "cursor": {
      const c = nonEmptyString(d.cursor);
      if (c && /^\d+$/.test(c)) {
        state.cursor = c;
        state.cursorAt = nonEmptyString(d.at);
      }
      break;
    }
  }
}

/**
 * Single transition function for volatile runtime wake state (in-turn membership,
 * in-flight pickup backoff, and Ready -> Queued -> Interrupted -> Retained overlay).
 */
function transitionVolatile(volatile, ledger, d) {
  switch (d.op) {
    case "start_pickup": {
      const batch = d.batch;
      if (batch?.phase !== "AwaitingPickup") return;
      const prev = volatile.pickup.get(batch.id);
      if (prev?.phase === "PickingUp") return;
      volatile.pickup.set(batch.id, {
        phase: "PickingUp",
        due: 0,
        attempt: prev?.attempt ?? 0,
      });
      break;
    }
    case "retry_pickup": {
      const batch = d.batch;
      const prev = volatile.pickup.get(batch?.id);
      if (batch?.phase !== "AwaitingPickup" || prev?.phase !== "PickingUp") return;
      const attempt = prev.attempt + 1;
      volatile.pickup.set(batch.id, {
        phase: "Backoff",
        due: d.at + computeBackoffDelay(attempt, {
          baseDelayMs: FORUM_QUIET_MS,
          maxDelayMs: d.deferred ? TRASH_RETRY_LIMIT_MS : FORUM_LIMIT_MS,
        }),
        attempt,
      });
      break;
    }
    case "queue": {
      const batch = d.batch;
      if (batch?.phase === "Ready" && !volatile.batchPhase.has(batch.id)) {
        volatile.batchPhase.set(batch.id, "Queued");
      }
      break;
    }
    case "retry_send": {
      if (volatile.batchPhase.get(d.batch?.id) === "Queued") volatile.batchPhase.delete(d.batch.id);
      break;
    }
    case "retain_topic": {
      // Only posts after Esc qualify. A pre-existing waiting window must not undo Esc.
      if (volatile.afterAbort) {
        volatile.afterAbort.add(d.wake);
        return [];
      }
      const batches = [];
      for (const prior of allLedgerWakes(ledger)) {
        if (
          prior.forum?.phase === "Ready" &&
          volatile.batchPhase.get(prior.forum.id) === "Interrupted" &&
          forumKey(prior.event) === d.topicKey
        ) {
          volatile.batchPhase.set(prior.forum.id, "Retained");
          batches.push(prior.forum.id);
        }
      }
      return batches;
    }
    case "request": {
      volatile.inTurn = new Set(d.matches);
      break;
    }
    case "turn_end": {
      // Keep the interrupted message for recovery. It must not block a later
      // human request, or trigger an automatic retry of an aborted turn.
      for (const wake of allLedgerWakes(ledger)) {
        if (
          volatile.inTurn.has(wake.id) &&
          wake.forum?.phase === "Ready" &&
          volatile.batchPhase.get(wake.forum.id) === "Queued"
        ) {
          volatile.batchPhase.set(wake.forum.id, "Interrupted");
        }
      }
      volatile.inTurn.clear();
      if (d.outcome === "aborted") volatile.afterAbort = new Set();
      break;
    }
    case "set_aside": {
      // The run is over and did not read these. Their text is in the session for its next
      // request, and must not block a later human post on the topic.
      for (const wake of allLedgerWakes(ledger)) {
        if (
          wake.forum?.phase === "Ready" &&
          volatile.batchPhase.get(wake.forum.id) === "Queued" &&
          !d.except.has(wake.forum.id)
        ) {
          volatile.batchPhase.set(wake.forum.id, "Interrupted");
        }
      }
      const fresh = volatile.afterAbort;
      volatile.afterAbort = null;
      return fresh;
    }
    case "reset": {
      volatile.afterAbort?.clear();
      volatile.pickup.clear();
      const liveBatches = new Set();
      for (const wake of allLedgerWakes(ledger)) {
        if (wake.forum?.id) liveBatches.add(wake.forum.id);
      }
      for (const batchId of volatile.batchPhase.keys()) {
        if (!liveBatches.has(batchId)) volatile.batchPhase.delete(batchId);
      }
      break;
    }
    case "prune_delivered": {
      const wake = d.wake;
      if (!wake) return;
      volatile.inTurn.delete(wake.id);
      const batchId = wake.forum?.id;
      if (batchId && !allLedgerWakes(ledger).some((w) => w.forum?.id === batchId)) {
        volatile.batchPhase.delete(batchId);
        volatile.pickup.delete(batchId);
      }
      break;
    }
  }
}

/** The pages that the tools of this session published, oldest first: the results in its transcript. */
function publications(entries) {
  return (Array.isArray(entries) ? entries : [])
    .map((entry) => entry?.type === "message" && entry.message?.role === "toolResult" && !entry.message.isError &&
      ["postbox_publish", "publish"].includes(entry.message.toolName) ? entry.message.details : null)
    .filter((details) => details?.artifact && Number.isSafeInteger(details.revision?.rev))
    .map(({ artifact, revision }) => ({ artifact, rev: revision.rev }));
}

/** Fold the records of one address. A fork with a copied branch never inherits its parent's waits. */
export function restoreSubscriptionLedger(entries, sessionId, address = null) {
  const state = {
    /** The one address of these records, or null when they are of the whole session. */
    address,
    active: new Map(),
    pending: new Map(),
    archived: new Map(),
    delivered: new Set(),
    skipped: new Set(),
    cancelled: new Set(),
    cursor: null,
    /** The address that saved the cursor. */
    cursorAt: null,
    /** The database that numbered these events, or null for a hub that does not tell. */
    journal: null,
    epoch: 0,
  };
  for (const entry of Array.isArray(entries) ? entries : []) {
    if (entry?.type !== "custom" || entry.customType !== SUBSCRIPTION_ENTRY_TYPE) continue;
    const d = entry.data;
    if (!d || d.sessionId !== sessionId || !DURABLE_LEDGER_OPS.has(d.op)) continue;
    transitionLedger(state, d);
  }
  return state;
}

/** How often held messages look for the end of a compaction. */
const IDLE_CHECK_MS = 250;
/** How long a run that Pi was asked for may take to begin. */
const START_LIMIT_MS = 30_000;
/** The hub holds a claim in doubt for 5 seconds, so the first number is only the pause between two of them. */
const JOIN_RETRY = Object.freeze({ baseDelayMs: 500, maxDelayMs: 10_000 });
const TRASH_RETRY_LIMIT_MS = 5 * 60_000;

function usesHttpPresence(client) {
  if (typeof client?.usesHttpPresence === "function") return client.usesHttpPresence();
  if (typeof client?.usesHttpTransport === "function") return client.usesHttpTransport();
  return true;
}

// Retry once after startup, then on heartbeats. A concurrent whoami tool
// call can settle the lookup first. Late responses cannot reopen a session.
function recoverIdentity(client, peer, apply, reportError) {
  /** @type {"Waiting" | "LookingUp" | "Closed"} */
  let phase = "Waiting";
  const verified = (me) => transition("identity", me);
  function transition(event, value) {
    if (phase === "Closed") return;
    if (event === "retry") {
      if (phase === "LookingUp") return;
      phase = "LookingUp";
      void client.whoami().then(verified, (err) => transition("error", err));
      return;
    }
    if (event === "error") {
      phase = "Waiting";
      reportError(value);
      return;
    }
    if (event === "identity") {
      const agent = nonEmptyString(value?.principal_id);
      if (!agent || (client.peer ?? client.principal) !== peer || (value.peer && value.peer !== peer)) {
        transition("error", new Error("Postbox identity does not match the current peer."));
        return;
      }
      if (!apply(agent)) {
        phase = "Waiting";
        return;
      }
    }
    phase = "Closed";
    client.off?.("identity", verified);
  }
  client.on?.("identity", verified);
  return { retry: () => transition("retry"), stop: () => transition("stop") };
}

function askerMatchesPrincipal(asker, principal) {
  if (typeof asker !== "string" || typeof principal !== "string") return false;
  if (asker === principal) return true;
  if (asker.includes("@") && principal.includes("@")) return false;
  return asker.split("@")[0] === principal.split("@")[0];
}

/**
 * Pi extension entrypoint for Postbox.
 *
 * Registers:
 * - Postbox tools (fast peer RPC, durable threads & GTD, human approvals, artifacts, and reactive reply subscriptions).
 * - `/inbox` slash command opening the GTD TUI overlay.
 * - `session_start` / `session_shutdown` lifecycle hooks for peer registration, periodic heartbeats, graceful disconnect, SSE wake delivery, and message delivery.
 *
 * @param {{ registerTool: Function, registerCommand: Function, on: Function, sendMessage: Function, appendEntry?: Function }} pi
 * @param {{ client?: PostboxClient, heartbeatIntervalMs?: number, onWake?: Function, onReply?: Function, onError?: Function, now?: () => number, directory?: ReturnType<typeof createDirectory>, markdown?: { kind: string, lines: Function } | null }} [options]
 */
export default function registerPostboxExtension(pi, options = {}) {
  const client = options.client ?? new PostboxClient();
  // Thread titles and attachments for the transcript rows, fetched on first sight.
  const directory = options.directory ?? createDirectory(client);
  const heartbeatIntervalMs =
    typeof options.heartbeatIntervalMs === "number" && options.heartbeatIntervalMs > 0
      ? options.heartbeatIntervalMs
      : DEFAULT_HEARTBEAT_INTERVAL_MS;
  let watcher = null;
  let identityRecovery = null;
  let heartbeatTimer = null;
  let heartbeatFailures = 0;
  let forumTimer = null;
  let forumListening = false;
  let closed = false;
  let sessionStarted = false;
  let lastCtx = null;
  let lastRegisterInfo = null;
  let savedParentEnv = null;
  /** @type {{ key: string, target: Record<string, unknown>, since: number | null, once: boolean }[]} */
  const pendingSubscriptions = [];
  let ledger = restoreSubscriptionLedger([], null);
  let volatile = createVolatileWakeState();
  /** Watcher subscription id -> stable ledger key. */
  const watcherIdToKey = new Map();
  let sessionId = null;
  /** The saved records of this session, its key at the hub, and what keeps that key when the file moves. */
  let records = [];
  let hubKey = null;
  /** @type {ReturnType<typeof identify> | null} */
  let home = null;
  /** What the agent must still hear about the address that this session left. @type {{ left: import("./session_address.mjs").Left, isSaved: boolean } | null} */
  let notice = null;
  let manager = null;
  /** The address whose records `ledger` has. Null until the hub answers. */
  let address = null;
  let joining = null;
  let joinTimer = null;
  let joinFailures = 0;
  /** What the user saw since the last success. Each try can fail in the same way. */
  const joinErrors = new Set();
  /** The saved messages of this address that the agent did not get yet. */
  let saved = [];
  const nowMs = typeof options.now === "function" ? options.now : () => Date.now();
  const readTabLabel = typeof options.readTabLabel === "function" ? options.readTabLabel : () => readRexTabLabel();
  /** The terminal tab name, as of the last read that got an answer. */
  let tabLabel = null;
  let tabRead = null;
  // Skip `rex window ls --json` spawns when POSTBOX_NAME or Pi sessionName already takes priority.
  const isTabLabelOverridden = (ctx = lastCtx) => {
    if (sanitizeDisplayName(process.env.POSTBOX_NAME)) return true;
    const sessionName =
      typeof ctx?.sessionManager?.getSessionName === "function"
        ? ctx.sessionManager.getSessionName()
        : undefined;
    return Boolean(sanitizeDisplayName(sessionName));
  };
  // A failed read keeps the last name, so one slow rex call does not rename the session.
  // One read at a time: a slow rex must not pile up processes.
  const refreshTabLabel = (ctx = lastCtx) => {
    if (isTabLabelOverridden(ctx)) return Promise.resolve();
    tabRead ??= (async () => {
      try {
        const next = await readTabLabel();
        if (next !== undefined) tabLabel = typeof next === "string" ? next : null;
      } catch (err) {
        reportError(err);
      } finally {
        tabRead = null;
      }
    })();
    return tabRead;
  };
  // The first handle comes from the best name, so wait a short time for the tab name.
  const refreshTabLabelBounded = (ctx = lastCtx) => {
    if (isTabLabelOverridden(ctx)) return Promise.resolve();
    let timer = null;
    const limit = new Promise((resolve) => {
      timer = setTimeout(resolve, REX_TIMEOUT_MS + 250);
      timer.unref?.();
    });
    return Promise.race([refreshTabLabel(ctx), limit]).finally(() => clearTimeout(timer));
  };

  const reportError = (err) => {
    if (joining && isShown(err.message)) return;
    if (typeof options.onError === "function") options.onError(err);
    else if (lastCtx?.hasUI) lastCtx.ui.notify(`Postbox: ${err.message}`, "warning");
    else process.emitWarning(err);
  };
  const isShown = (text) => joinErrors.has(text) || !joinErrors.add(text);
  // A theme problem in a row is told once, after the frame that found it.
  onPaintProblem((message) => queueMicrotask(() => reportError(new Error(message))));
  // What /inbox remembers in this session: threads opened, threads with news.
  const inboxFeed = createInboxFeed({ onError: reportError });

  const persist = (op, data) => {
    const entry = { op, sessionId, at: client.peer ?? client.principal, ...data };
    try {
      pi.appendEntry?.(SUBSCRIPTION_ENTRY_TYPE, entry);
    } catch (err) {
      reportError(err);
      return false;
    }
    transitionLedger(ledger, entry);
    return true;
  };
  /** For a record without which this session would wait for the wrong thing. */
  const save = (op, data) => {
    if (!persist(op, data)) throw new Error("the subscription was not saved");
  };

  const attachToWatcher = (spec) => {
    const handle = watcher.subscribe({ target: spec.target, since: spec.since, once: spec.once });
    if (handle && typeof handle.id === "string") watcherIdToKey.set(handle.id, spec.key);
    return handle;
  };

  const detachFromWatcher = (key) => {
    for (const [id, other] of watcherIdToKey) {
      if (other !== key) continue;
      watcherIdToKey.delete(id);
      watcher.unsubscribe(id);
    }
  };

  /** A watch of an earlier version, which does not say which revision of a form it asked about. */
  const isUnbound = ({ kind, artifact_rev, words_only }) => kind === "artifact" ? artifact_rev === undefined : kind === "human_thread" && !words_only;
  const savedBy = (watches) => allLedgerWakes(ledger).filter(({ keys }) => watches.some(({ key }) => keys.has(key)));
  /** The answers that these watches saved and that are not to this revision. Without a revision, that is each answer. */
  const unprovenOf = (watches, rev) => savedBy(watches).filter(({ event }) =>
    event.kind === "form_answered" && (rev === undefined || event.artifact_rev !== rev));
  /** Only these: the same watch can have saved the right answer too, and the hub does not always have that one any more. */
  const drop = (wakes) => {
    for (const { id, epoch, event: { seq } } of wakes) save("delivered", { seq, id, epoch, dropped: true });
  };

  /**
   * Saves a watch and starts it. A session has one watch for each page: the watch of a new revision takes the place of the
   * ones before it and starts where they were, so a comment on its way is not lost. An earlier version watched the thread.
   * The newest revision wins, also when the hub's answer for an older one comes later.
   */
  const startWatch = (spec) => {
    const { artifact_id, artifact_rev, thread_id } = spec.target;
    const before = artifact_rev === undefined ? [] : [...ledger.active.values()].filter(({ key, auto, target }) =>
      !auto && key !== spec.key && (target.artifact_id === artifact_id || (target.kind === "human_thread" && target.thread_id === thread_id)));
    const newer = before.find(({ target }) => target.artifact_rev > artifact_rev);
    if (newer) return { id: newer.key };
    // What old watches saved goes to the agent only when it passes the check. When an answer does not, this watch reads again
    // from their start. It can do that only when this ledger knows by its numbers what the agent has already.
    const old = before.filter(({ target }) => isUnbound(target));
    const unproven = unprovenOf(old, artifact_rev);
    const again = unproven.length > 0 && savedBy(old).every((wake) => ledger.pending.get(wake.event.seq) === wake);
    const starts = [spec.since, ...before.map((rec) => again && old.includes(rec) ? rec.since : rec.lastSeq)].filter((seq) => seq !== null);
    spec.since = starts.length ? Math.min(...starts) : null;
    save("add", spec);
    drop(unproven);
    for (const rec of before) {
      save("retire", { key: rec.key });
      detachFromWatcher(rec.key);
    }
    return attachToWatcher(spec);
  };

  /**
   * A watch of an earlier version does not say which revision of a form it asked about. It gets that revision when the
   * transcript shows that this session published it, or when the form has only one. Else another session can have changed
   * the question, so no approval comes by itself, and the agent hears why.
   */
  const bindOldWatch = async (rec, entries, head) => {
    const { kind, artifact_id, thread_id } = rec.target;
    if (rec.auto || !ledger.active.has(rec.key) || !isUnbound(rec.target)) return;
    const fits = (page) => page?.kind === "form" && (kind === "artifact" ? page.id === artifact_id : page.thread_id === thread_id);
    let form = publications(entries).findLast(({ artifact }) => fits(artifact));
    let asks = true;
    if (!form) {
      try {
        const pages = kind === "artifact" ? [(await client.getArtifact(artifact_id)).artifact] : await client.listThreadArtifacts(thread_id);
        const forms = pages.filter(fits);
        asks = forms.length > 0;
        if (!asks && kind === "artifact") return; // Comments: no revision decides about them.
        if (forms.length === 1 && forms[0].current_rev === 1) form = { artifact: forms[0], rev: 1 };
      } catch (err) {
        reportError(err);
      }
    }
    const start = (target, since, once) => startWatch({ key: randomUUID(), target: normalizeSubscriptionTarget(target), since: since ?? head, once });
    // The new watch is in the file before the old one ends: a window that stops between them loses no answer.
    if (form) start({ kind: "artifact", artifact_id: form.artifact.id, artifact_rev: form.rev, thread_id: form.artifact.thread_id }, rec.lastSeq, false);
    else if (kind === "human_thread") {
      const has = [...ledger.active.values()].some(({ target }) => target.words_only && target.thread_id === thread_id);
      if (!has) start({ ...rec.target, words_only: true }, rec.lastSeq, rec.once);
    }
    if (ledger.active.has(rec.key)) {
      drop(unprovenOf([rec], form?.rev));
      save("retire", { key: rec.key });
    }
    if (form || !asks) return; // This session asked nothing there. A form that comes later is of another session.
    const place = artifact_id ?? thread_id;
    pi.sendMessage?.({
      customType: REPLY_TYPE, display: true, details: {},
      content: `[Postbox] An earlier version of Postbox watched ${artifact_id ? "the form" : "the thread"} ${label(place)} for you, and it did not save which revision of the question was yours. Another session can have changed the question, so no answer to the form comes to you by itself, and none counts as an approval. Read it with postbox_read({ what: ${jsonLine(place)} }), and publish your question again if you still need the answer.`,
    }, { triggerTurn: false });
  };

  const exportParentPeerEnv = () => {
    if (savedParentEnv === null) {
      savedParentEnv = {
        peer: process.env.POSTBOX_PARENT_PEER,
        harness: process.env.POSTBOX_PARENT_HARNESS,
      };
    }
    // Until the hub answers, the name of a window is only a proposal.
    const parentPeer = client.window ? address : nonEmptyString(client.peer) ?? nonEmptyString(client.principal);
    if (parentPeer) {
      process.env.POSTBOX_PARENT_PEER = parentPeer;
    } else {
      delete process.env.POSTBOX_PARENT_PEER;
    }
    process.env.POSTBOX_PARENT_HARNESS = nonEmptyString(client.harness) ?? "pi";
  };

  const restoreParentPeerEnv = () => {
    if (savedParentEnv === null) return;
    if (savedParentEnv.peer === undefined) {
      delete process.env.POSTBOX_PARENT_PEER;
    } else {
      process.env.POSTBOX_PARENT_PEER = savedParentEnv.peer;
    }
    if (savedParentEnv.harness === undefined) {
      delete process.env.POSTBOX_PARENT_HARNESS;
    } else {
      process.env.POSTBOX_PARENT_HARNESS = savedParentEnv.harness;
    }
    savedParentEnv = null;
  };

  // Pi reserves a path before it creates the file. Setup entries alone are
  // volatile until the first prompt, even with persistence enabled.
  function canRecoverForum() {
    if (!forumListening) return false;
    const manager = lastCtx?.sessionManager;
    if (typeof manager?.getSessionFile !== 'function') return true;
    const path = nonEmptyString(manager.getSessionFile());
    return Boolean(path && existsSync(path));
  }

  const sendPeerHeartbeat = (displayNameOverride = undefined, modelOverride = undefined) => {
    const hbFn =
      typeof client.heartbeatPeer === "function"
        ? client.heartbeatPeer.bind(client)
        : typeof client.heartbeat === "function"
          ? client.heartbeat.bind(client)
          : null;
    if (!hbFn) return;
    const payload = {
      peer: client.peer ?? client.principal,
      harness: nonEmptyString(client.harness) ?? "pi",
      forum_listening: canRecoverForum(),
    };
    const activeName = displayNameOverride ?? client.displayName;
    if (activeName) {
      payload.displayName = activeName;
    }
    const activeModel = modelOverride ?? client.model;
    if (activeModel) {
      payload.model = activeModel;
    }
    return Promise.resolve(hbFn(payload)).then((answer) => {
      heartbeatFailures = 0;
      // Another window of the session ended. This one goes on with what that one waited for.
      if (answer?.work_left && client.window && !closed && sessionStarted) return rejoin();
    }, (err) => {
      if ((err?.status === 403 || err?.status === 409) && !closed && sessionStarted) return rejoin();
      heartbeatFailures += 1;
      if (typeof options.onError === "function") {
        options.onError(err);
      } else if (heartbeatFailures === HEARTBEAT_FAILURES_BEFORE_WARNING && !closed) {
        reportError(new Error(`${heartbeatFailures} heartbeats in a row failed: ${err?.message ?? err}`));
      }
    });
  };

  const syncSessionModel = (ctxOrModel, { sendHeartbeat = true } = {}) => {
    const next = extractModelName(ctxOrModel);
    if (!next) {
      return false;
    }
    const changed =
      typeof client.setModel === "function"
        ? client.setModel(next)
        : client.model !== next
          ? ((client.model = next), true)
          : false;
    if (changed && lastRegisterInfo) {
      lastRegisterInfo = { ...lastRegisterInfo, model: next };
    }
    if (changed && sendHeartbeat && !closed && sessionStarted) {
      if (usesHttpPresence(client)) {
        sendPeerHeartbeat(undefined, next);
      }
    }
    return changed;
  };

  const syncSessionDisplayName = (ctx, { sendHeartbeat = true } = {}) => {
    if (ctx) {
      lastCtx = ctx;
    }
    const activeCtx = ctx ?? lastCtx;
    const sessionName =
      typeof activeCtx?.sessionManager?.getSessionName === "function"
        ? activeCtx.sessionManager.getSessionName()
        : undefined;
    const next = deriveSessionDisplayName({
      sessionName,
      rexLabel: tabLabel,
      cwd: activeCtx?.cwd ?? process.cwd(),
      env: process.env,
    });
    if (!next) {
      return false;
    }
    const changed =
      typeof client.setDisplayName === "function"
        ? client.setDisplayName(next)
        : client.displayName !== next
          ? ((client.displayName = next), true)
          : false;
    if (changed && lastRegisterInfo) {
      lastRegisterInfo = { ...lastRegisterInfo, displayName: next };
    }
    if (changed && sendHeartbeat && !closed && sessionStarted) {
      if (usesHttpPresence(client)) {
        sendPeerHeartbeat(next);
      }
    }
    return changed;
  };

  const clearHeartbeat = () => {
    if (heartbeatTimer !== null) {
      clearInterval(heartbeatTimer);
      heartbeatTimer = null;
    }
  };

  const stopWatcher = () => {
    identityRecovery?.stop();
    identityRecovery = null;
    if (watcher) {
      watcher.stop();
      watcher = null;
    }
  };

  const attachInbox = (rec, selfIdentities) => {
    save("add", rec);
    const inbox = attachToWatcher(rec);
    if (rec.target.wake_agent) return;
    // Keep direct messages live during an identity outage. Once verified,
    // replay from the registration boundary, not the latest direct message.
    identityRecovery = recoverIdentity(client, rec.target.peer, (agent) => {
      const current = ledger.active.get(rec.key);
      const target = { ...rec.target, wake_agent: agent };
      if (!current || !persist("add", { ...rec, target, since: current.lastSeq })) return false;
      selfIdentities.push(agent);
      watcher.setSelfPrincipal(selfIdentities);
      inbox.unsubscribe();
      watcherIdToKey.delete(inbox.id);
      attachToWatcher({ ...rec, target, since: current.since });
      identityRecovery = null;
      return true;
    }, reportError);
  };

  const batchMembers = (wake) => {
    const batch = wake.forum?.phase === "Waiting" ? null : wake.forum;
    if (!batch) return [wake];
    if (wake.epoch === ledger.epoch) {
      const inCurrent = batch.seqs
        .map((n) => ledger.pending.get(n))
        .filter((w) => w?.forum === batch);
      if (inCurrent.length) return inCurrent;
    }
    return [...ledger.archived.values()]
      .filter((w) => w.forum === batch)
      .sort((a, b) => a.event.seq - b.event.seq);
  };

  const replyMessage = (wake) => {
    const batch = wake.forum?.phase === "Waiting" ? null : wake.forum;
    // A crash can occur between two per-event completion records.
    const members = batchMembers(wake);
    const seqs = members.map((w) => w.event.seq);
    return {
      customType: REPLY_TYPE,
      display: true,
      content: members.map((w) => formatReplySummary(w.event, messageTool.name())).join("\n"),
      // events: what the transcript draws; the model gets only `content`.
      details: {
        sessionId,
        id: batch?.id ?? wake.id,
        seq: seqs[0],
        ...(batch && { seqs }),
        events: members.map((w) => eventForDisplay(w.event)),
      },
    };
  };

  // Wakes for a busy session wait here, in order, not in Pi's queue: Esc and Alt+Up empty that
  // queue, and /compact keeps it for a later run. `run` follows Pi's run events; "Starting" is a
  // run that Pi was asked for and has not begun.
  /** @type {Map<object, "Wake" | "Keep">} Failed appends after Esc must not start a turn. */
  const held = new Map();
  /** @type {"Idle" | "Starting" | "Preparing" | "Running" | "Settling"} */
  let run = "Idle";
  let preparing = null;
  let startLimit = 0;
  let heldTimer = null;
  let sendFailures = 0;
  let lastSendError = null;
  const sendSucceeded = () => {
    sendFailures = 0;
    lastSendError = null;
    return true;
  };
  // A message was written to a busy session and no model request has come after it.
  let unread = false;

  const sessionIsBusy = () => run !== "Idle" || lastCtx?.isIdle?.() === false;

  // The wake as the ledger has it now: a cancelled one is gone, and a batch may have lost its first member.
  const stillPending = (wake) => {
    if (!wake.forum) {
      if (ledger.pending.get(wake.event.seq) === wake) return wake;
      return ledger.archived.get(wake.id) === wake ? wake : undefined;
    }
    return batchMembers(wake)[0];
  };

  // Pi 1.12 returns void even when _prepareRun rejects. In that case isIdle becomes
  // true again without agent_start. A deferred start, by contrast, begins idle.
  const transitionRun = (phase, wake = null) => {
    run = phase;
    preparing = wake;
    if (phase === "Starting") startLimit = nowMs() + START_LIMIT_MS;
    if (phase === "Starting" || phase === "Preparing") watchForIdle();
  };

  const retrySend = (owner, wake, err, mode = "Wake") => {
    if (ledger !== owner || !sessionStarted) return false;
    if (preparing === wake) transitionRun("Idle");
    sendFailures += 1;
    const pending = stillPending(wake);
    if (pending && !volatile.inTurn.has(pending.id)) {
      transitionVolatile(volatile, ledger, { op: "retry_send", batch: pending.forum });
      held.set(pending, mode);
      watchForIdle();
    }
    const message = err instanceof Error ? err.message : String(err);
    if (message !== lastSendError) {
      lastSendError = message;
      reportError(err);
    }
    return false;
  };

  // A trigger can run until settlement. Only await adapters that return a promise
  // for a non-triggering append, so the boundary can count successful writes.
  const sendWake = (wake, starts, mode, deferred) => {
    const owner = ledger;
    // A trailing Keep may carry the only trigger for earlier successful appends.
    const failed = err => retrySend(owner, wake, err, starts ? "Wake" : mode);
    const accepted = () => starts || owner !== ledger || sendSucceeded();
    transitionVolatile(volatile, ledger, { op: "queue", batch: wake.forum });
    try {
      const result = pi.sendMessage(replyMessage(wake), starts ? { triggerTurn: true, deliverAs: "steer" } : { triggerTurn: false });
      if (starts && run !== "Running" && lastCtx?.isIdle) {
        // Pi defers only during settlement. An always-idle adapter supplies no
        // failure signal, so its sends retain the start timeout only.
        const idle = lastCtx.isIdle();
        const recoverable = !idle || deferred || typeof result?.then === "function";
        transitionRun(idle ? "Starting" : "Preparing", recoverable ? wake : null);
      }
      if (typeof result?.then === "function") {
        const resultPromise = Promise.resolve(result).then(accepted, failed);
        if (!starts) return resultPromise;
        return true;
      }
      return accepted();
    } catch (err) {
      return failed(err);
    }
  };

  /** @param {"Start" | "Defer" | "Append" | "Keep"} intent */
  const deliverHeld = (intent) => {
    clearTimeout(heldTimer);
    heldTimer = null;
    // A retry and a forum scan can refer to different members of the same batch.
    const pending = new Map();
    for (const [wake, mode] of held) {
      const current = stillPending(wake);
      if (current) pending.set(current, intent === "Keep" ? "Keep" : mode);
    }
    held.clear();
    const trigger = (intent === "Start" || intent === "Defer") && [...pending.values()].includes("Wake");
    const results = [...pending].map(([wake, mode], i) =>
      sendWake(wake, trigger && i === pending.size - 1, mode, intent === "Defer"));
    return results.some(r => r?.then) ? Promise.all(results).then(sent => sent.some(Boolean)) : results.some(Boolean);
  };

  // A normal run delivers at turn_end. Check compaction, preparation and deferred
  // starts here because they can end without a turn event.
  const watchForIdle = () => {
    clearTimeout(heldTimer);
    heldTimer = null;
    if (!sessionStarted || run === "Running" || run === "Settling" || (!held.size && run === "Idle")) return;
    // Failed preparation becomes observable only at this check. Count its wait
    // as the retry delay instead of adding a second timer after detection.
    const retryDelay = computeBackoffDelay(sendFailures + Number(run === "Preparing"), {
      baseDelayMs: IDLE_CHECK_MS, maxDelayMs: START_LIMIT_MS,
    });
    const delay = run === "Starting" ? Math.max(IDLE_CHECK_MS, startLimit - nowMs()) : retryDelay;
    heldTimer = setTimeout(() => {
      heldTimer = null;
      if (!sessionStarted || run === "Running" || run === "Settling") return;
      if (lastCtx?.isIdle?.() === false) return watchForIdle();
      if (run === "Starting" && nowMs() < startLimit) return watchForIdle();
      if (preparing) {
        retrySend(ledger, preparing, new Error("Pi returned to idle before the Postbox turn started."));
      }
      transitionRun("Idle");
      if (held.size) deliverHeld("Start");
    }, delay);
    heldTimer.unref?.();
  };

  const enqueue = (...wakes) => {
    for (const wake of wakes) held.set(wake, "Wake");
    if (!held.size) return;
    if (!sessionIsBusy()) deliverHeld("Start");
    else if (run === "Idle" || run === "Starting") watchForIdle();
  };

  const work = createWorkReporter(client, { onError: reportError });
  // A run without a session on the screen has no context yet, and its folder is the one of the program.
  const eventPosts = createEventPosts(client, { cwd: () => lastCtx?.cwd ?? process.cwd(), onError: reportError });
  const stopEventPosts = pi.events?.on?.(POST_EVENT, eventPosts.post);
  pi.on("agent_start", (_event, ctx) => {
    if (sessionStarted) work.start(ctx);
    // A prior deferred action can run to completion before Pi invokes our trigger.
    sendSucceeded();
    transitionRun("Running", run === "Preparing" ? null : preparing);
    clearTimeout(heldTimer);
    heldTimer = null;
  });

  const pickup = async (owner, ownerEpoch, batch, event) => {
    let deferred = false;
    try {
      // A new address can recover the saved batch, never claim fresh work for the old peer.
      const old = event.notify_peer === client.peer ? undefined : event.notify_peer;
      const receipt = await client.pickupNotifications(event.thread_id, batch.ids, batch.id, old);
      if (ledger !== owner || owner.epoch !== ownerEpoch || !sessionStarted) return;
      if (!validPickup(batch.ids, receipt?.accepted)) throw new Error("Invalid forum pickup response");
      if (persist("pickup", { seq: batch.seqs[0], id: batch.id, accepted: receipt.accepted })) {
        volatile.pickup.delete(batch.id);
        flushForum();
        return;
      }
    } catch (err) {
      if (ledger !== owner || owner.epoch !== ownerEpoch || !sessionStarted) return;
      // The hub defers pickup while a topic is in Trash. Keep the durable
      // batch until restore or purge without sending repeated UI warnings.
      deferred = err?.status === 409;
      if (!deferred) reportError(err);
    }
    transitionVolatile(volatile, owner, { op: "retry_pickup", batch, at: nowMs(), deferred });
    flushForum();
  };

  const flushForum = () => {
    clearTimeout(forumTimer);
    forumTimer = null;
    if (!sessionStarted) return;
    const now = nowMs();
    let next = Infinity;
    const ready = [];
    const { windows, batches } = forumSchedule(ledger.pending, volatile);
    for (const { due, seqs } of windows) {
      if (due > now) {
        next = Math.min(next, due);
        continue;
      }
      seqs.sort((a, b) => a - b);
      const first = ledger.pending.get(seqs[0]);
      if (first.event.delivery_id && first.event.notify_peer !== client.peer) {
        // These posts never entered a pickup request. Keep them available for reassignment.
        if (!persist("retire_window", { seqs })) next = Math.min(next, now + FORUM_QUIET_MS);
        continue;
      }
      if (persist("batch", { id: randomUUID(), seqs: seqs.slice(0, MAX_NOTIFICATION_IDS) })) {
        const wake = ledger.pending.get(seqs[0]);
        batches.set(wake.forum, wake);
      } else next = Math.min(next, now + FORUM_QUIET_MS); // Retry a failed session write without spinning.
    }
    for (const [batch, wake] of batches) {
      const phase = effectiveForumPhase(batch, volatile);
      if (phase === "Ready") {
        transitionVolatile(volatile, ledger, { op: "queue", batch });
        ready.push(wake);
      } else if (phase === "AwaitingPickup" && canRecoverForum()) {
        const due = pickupDue(batch, volatile);
        if (due > now) next = Math.min(next, due);
        else {
          transitionVolatile(volatile, ledger, { op: "start_pickup", batch });
          void pickup(ledger, ledger.epoch, batch, wake.event);
        }
      }
    }
    // Recover archived Ready forum batches after a crash/restart without letting
    // pre-reset batches block new-epoch windows in forumSchedule.
    const archivedBatches = new Map();
    for (const wake of ledger.archived.values()) {
      const batch = wake.forum;
      if (!batch || batch.phase !== "Ready") continue;
      if (effectiveForumPhase(batch, volatile) === "Ready" && !archivedBatches.has(batch.id)) {
        archivedBatches.set(batch.id, wake);
      }
    }
    for (const wake of archivedBatches.values()) {
      transitionVolatile(volatile, ledger, { op: "queue", batch: wake.forum });
      ready.push(wake);
    }
    if (next !== Infinity) {
      // A wall clock correction must not overflow Node's signed timer delay.
      forumTimer = setTimeout(flushForum, Math.min(next - now, FORUM_LIMIT_MS));
      forumTimer.unref?.();
    }
    enqueue(...ready);
  };

  // Another extension's turn_end can take back the call asked for there. Ask again for a
  // message that no request has had. Pi skips this event after Esc.
  pi.on("agent_before_settle", ({ outcome } = {}) => {
    if (outcome === "completed" && unread) return { continue: true };
  });

  const retainTopic = wake => {
    const batches = transitionVolatile(volatile, ledger, { op: "retain_topic", wake, topicKey: forumKey(wake.event) });
    if (batches.length) persist("retain_topic", { seq: wake.event.seq, id: wake.id, batches });
  };

  // Pi reports idle after continuations and auto-retries, not at agent_end.
  pi.on("agent_settled", (event, ctx) => {
    if (sessionStarted && ctx) lastCtx = ctx;
    const deferred = run === "Running" ? preparing : null;
    transitionRun("Settling", deferred);
    flushForum();
    void tellLeft();
    // After Esc the session keeps the messages for its next request, but starts no run:
    // the owner has just stopped one.
    const start = event?.aborted !== true;
    const except = new Set(start ? [...held.keys()].map(wake => wake.forum?.id).filter(Boolean) : []);
    if (deferred?.forum) except.add(deferred.forum.id);
    const fresh = transitionVolatile(volatile, ledger, { op: "set_aside", except });
    transitionRun("Idle");
    if (sessionStarted) work.settle(ctx);
    if (sessionStarted && (!deferred || !start)) deliverHeld(start ? "Defer" : "Keep");
    if (sessionStarted && deferred) transitionRun("Starting", deferred);
    unread = false;
    if (sessionStarted && fresh?.size) {
      for (const wake of fresh) {
        if (ledger.pending.get(wake.event.seq) === wake) retainTopic(wake);
      }
      flushForum();
    }
    if (sessionStarted && lastRegisterInfo && !lastRegisterInfo.forum_listening && canRecoverForum()) {
      lastRegisterInfo = {...lastRegisterInfo,forum_listening:true};
      return sendPeerHeartbeat();
    }
  });

  const handleReply = (ev, sub) => {
    const seq = validSeq(ev?.seq);
    const key = watcherIdToKey.get(sub?.id);
    if (closed || seq === null || (sub && !ledger.active.has(key))) return;
    if (typeof ev?.thread_id === "string") {
      directory.touchThread(ev.thread_id);
      inboxFeed.notify(ev.thread_id, ev.seq, eventSeconds(ev));
    }
    // Identity recovery rewinds the inbox for handoffs only. Do not repeat
    // direct messages, even after they fall out of the delivered-seq cache.
    const rec = ledger.active.get(key);
    if (rec?.auto && ev.kind !== "thread_state_changed" && seq <= rec.lastSeq) return;
    if (sub?.once) watcherIdToKey.delete(sub.id);
    options.onReply?.(ev, sub);
    if (ledger.delivered.has(seq) || ledger.skipped.has(seq) || (!rec?.auto && ownDeliveryComes(ledger, ev))) {
      if (key) persist("consume", { key, seq });
      return;
    }
    if (ledger.pending.has(seq)) {
      if (key) persist("pending", { key, seq });
      return;
    }
    const forum = forumInbox(ledger.active, ev);
    if (!persist("pending", { key, seq, id: randomUUID(), event: ev, ...(forum && { forumAt: nowMs() }) })) return;
    const wake = ledger.pending.get(seq);
    if (!wake) return;
    if (wake.forum) {
      retainTopic(wake);
      flushForum();
    } else enqueue(wake);
  };

  pi.on("context_with_system", ({ messages }) => {
    if (!sessionStarted) return;
    unread = false;
    // A crash after message_end may leave a custom_message in history as well as a pending
    // wake. Keep just the most recent copy in each request, without changing Pi's history.
    const seen = new Set();
    const matches = new Set();
    const omit = new Set();
    for (let i = messages.length - 1; i >= 0; i--) {
      const m = messages[i];
      if (m.role !== "custom" || m.customType !== REPLY_TYPE || m.details?.sessionId !== sessionId) continue;
      const { id, seq } = m.details;
      if (ledger.cancelled.has(id) || seen.has(id)) {
        omit.add(i);
        continue;
      }
      seen.add(id);
      const currentWake = ledger.pending.get(seq);
      const wake =
        currentWake && (currentWake.forum?.id ?? currentWake.id) === id
          ? currentWake
          : ledger.archived.get(id) ??
            [...ledger.archived.values()].find((w) => w.forum?.id === id);
      if (
        !wake ||
        (wake.forum && !["Queued", "Interrupted", "Retained"].includes(effectiveForumPhase(wake.forum, volatile)))
      ) {
        continue;
      }
      const expected = replyMessage(wake);
      if (id !== expected.details.id || m.content !== expected.content || seq !== expected.details.seq) continue;
      const seqs = expected.details.seqs;
      if (!seqs) {
        matches.add(wake.id);
      } else if (
        Array.isArray(m.details.seqs) &&
        m.details.seqs.length === seqs.length &&
        seqs.every((n, j) => m.details.seqs[j] === n)
      ) {
        for (const member of batchMembers(wake)) matches.add(member.id);
      }
    }
    transitionVolatile(volatile, ledger, { op: "request", matches });
    if (omit.size) return { messages: messages.filter((_, i) => !omit.has(i)) };
  });

  pi.on("turn_end", ({ outcome }, ctx) => {
    if (!sessionStarted) return;
    work.turn(ctx);
    savePlace();
    if (outcome === "completed") {
      for (const wake of allLedgerWakes(ledger)) {
        if (
          !volatile.inTurn.has(wake.id) ||
          !persist("delivered", { seq: wake.event.seq, id: wake.id, epoch: wake.epoch })
        ) {
          continue;
        }
        transitionVolatile(volatile, ledger, { op: "prune_delivered", wake });
        const ev = wake.event;
        if (ev.kind === "form_answered" && nonEmptyString(ev.thread_id) && nonEmptyString(ev.artifact_id) &&
            typeof client.ackDelivery === "function") {
          void client.ackDelivery(ev.thread_id, "picked_up", nonEmptyString(ev.artifact_id), ev.server_rev).catch(reportError);
        }
      }
    }
    transitionVolatile(volatile, ledger, { op: "turn_end", outcome });
    flushForum();
    // Pi appends these after the tool results of this turn, so the next model call has them. A
    // failed or aborted turn keeps them for the retry or for agent_settled.
    if (outcome !== "completed") return;
    const owner = ledger;
    const continued = sent => {
      if (!sent || ledger !== owner || !sessionStarted) return;
      unread = true;
      return { continue: true };
    };
    const sent = deliverHeld("Append");
    return sent?.then ? sent.then(continued) : continued(sent);
  });

  const subscribeReply = ({ target, since = null, once = true }) => {
    const normalized = normalizeSubscriptionTarget({ ...target, forum_listening: false });
    const spec = { key: randomUUID(), target: normalized, since: validSeq(since), once: once !== false };
    const cancel = () => {
      const interested =
        ledger.active.has(spec.key) || allLedgerWakes(ledger).some((w) => w.keys.has(spec.key));
      return interested && persist("cancel", { key: spec.key });
    };
    if (watcher && typeof watcher.subscribe === "function") {
      spec.since ??= watcher.subscriptionCursor ?? null;
      if (spec.since === null && typeof watcher.fetchHeadSeq === "function") {
        throw new Error("Postbox cannot establish a journal cursor. Specify since or retry.");
      }
      const handle = startWatch(spec);
      return {
        ...handle,
        get state() {
          return handle.state;
        },
        unsubscribe() {
          if (!cancel()) return false;
          watcherIdToKey.delete(handle.id);
          handle.unsubscribe();
          return true;
        },
      };
    }
    pendingSubscriptions.push(spec);
    return {
      id: `pending-${pendingSubscriptions.length}`,
      target: normalized,
      since,
      once,
      state: Object.freeze({ phase: "Active", lastSeq: since }),
      unsubscribe() {
        const idx = pendingSubscriptions.indexOf(spec);
        if (idx !== -1) {
          pendingSubscriptions.splice(idx, 1);
          return true;
        }
        if (!cancel()) return false;
        detachFromWatcher(spec.key);
        return true;
      },
    };
  };

  const toolOptions = { subscribeReply, directory, listening: () => sessionStarted, messageTool: () => messageTool.name() };
  const mailbox = createMailbox(client, toolOptions);
  const messageTool = shareMessageTool(pi, (name) => createMessageTool(mailbox, { directory, name, listening: sessionStarted }), mailbox);
  for (const tool of [...createPostboxTools(client, toolOptions), ...createRetiredTools(client, toolOptions)]) pi.registerTool(tool);
  if (typeof pi.registerMessageRenderer === "function") {
    pi.registerMessageRenderer(REPLY_TYPE, createReplyRenderer({ lookup: () => directory, markdown: options.markdown ?? null }));
  }

  pi.registerCommand("inbox", {
    description: "Open the Postbox /inbox GTD TUI overlay",
    handler: async (_args, ctx) => {
      await openInboxOverlay(ctx?.ui, client, { directory, feed: inboxFeed, markdown: options.markdown ?? null });
    },
  });

  /** Every watch of the session got its events up to here when the last window stopped. */
  const savedCursor = () => validSeq(Number(ledger.cursor ?? NaN));

  const knownEntries = () => manager?.getEntries?.() ?? manager?.getBranch?.() ?? [];
  /** The records in the file now, also those that other windows of the session wrote. */
  const savedRecords = () => {
    const entries = savedEntries(nonEmptyString(manager?.getSessionFile?.()), knownEntries(), SUBSCRIPTION_ENTRY_TYPE);
    return readRecords(entries, manager?.getBranch?.() ?? knownEntries(), SUBSCRIPTION_ENTRY_TYPE, sessionId);
  };

  /** Pi reads the file at the start. Returns the records that other windows of the session wrote since the last call. */
  const loadRecords = () => {
    const seen = new Set([...records, ...knownEntries()].map(({ id }) => id));
    records = savedRecords();
    return records.filter(({ id }) => !seen.has(id));
  };

  /**
   * Fold the records of the address that this window has now. Two windows of a session write in one file, and the hub
   * gives each one its own address. A name that the user chose is for the whole session, and an old hub knows no windows.
   * Returns the messages that were saved and did not reach the agent.
   */
  const takeAddress = (next, hold, head) => {
    const own = hold && client.window ? next : null;
    const news = loadRecords();
    let had = new Set();
    if (next === address) {
      // Another window can have had this address while this one slept: what that one delivered or took is done.
      had = new Set(allLedgerWakes(ledger).map(({ id }) => id));
      if (own) for (const record of recordsOf(own, news)) transitionLedger(ledger, record.data, addedAfter(record, own));
    } else {
      address = next;
      held.clear();
      ledger = restoreSubscriptionLedger(own ? recordsOf(own) : records, sessionId, own);
      volatile = createVolatileWakeState();
      saved = [];
    }
    const left = own ? new Set([...(hold.idle ?? []), ...olderAddress(records)]) : [];
    for (const from of left) if (from !== own) takeWatches(from, hold, head);
    saved.push(...allLedgerWakes(ledger).filter((wake) => !wake.forum && !had.has(wake.id)));
  };

  /** This window can save a watch before it knows that another one took its watches. In the file, the watch comes after that. */
  const addedAfter = (record, at) => new Set(records.slice(records.indexOf(record) + 1)
    .filter(({ data }) => data.op === "add" && data.at === at).map(({ data }) => data.key));

  /**
   * An older version reads the whole file as one ledger. What it delivered after a window of this version had the address is
   * done here too. The numbers from before that can be of another database.
   */
  const recordsOf = (at, from = records) => {
    let isKnown = false;
    return from.filter(({ data }) => {
      if (data.at === at && !data.isOlder) isKnown = true;
      return data.at === at || (data.op === "take" && data.from === at) || (isKnown && data.isOlder && data.op === "delivered");
    });
  };

  /**
   * Go on with what an ended window of this session waited for, and with what it did not finish. One record moves all of
   * it, and it is in the file before this window opens its stream. Until then, no other window gets the old address.
   * The peer messages to the old address stay there.
   */
  const takeWatches = (from, hold, head) => {
    const left = restoreSubscriptionLedger(recordsOf(from), sessionId, from);
    const place = left.journal !== null && left.journal !== hold.journal ? 0 : head ?? Infinity; // As in resetJournal.
    const known = (seq) => seq === null ? null : Math.min(seq, place);
    const end = left.cursorAt === from ? validSeq(Number(left.cursor)) : null;
    const pageOf = ({ target }) => target.artifact_rev === undefined ? null : target.artifact_id;
    const older = [];
    const watches = [];
    for (const rec of left.active.values()) {
      if (rec.auto) continue;
      // Each page has one watch in a session, and the newest revision keeps it.
      const same = pageOf(rec) && [...ledger.active.values()].find((other) => pageOf(other) === pageOf(rec));
      if (same && same.target.artifact_rev >= rec.target.artifact_rev) continue;
      if (same) older.push(same.key);
      watches.push({ key: rec.key, target: rec.target, once: rec.once, since: known(rec.since), lastSeq: known(rec.lastSeq ?? end) });
    }
    const wakes = allLedgerWakes(left)
      .filter((wake) => !wake.forum && ![...wake.keys].some(isInboxKey) && !ledger.pending.has(wake.event.seq) && !ledger.delivered.has(wake.event.seq))
      .map(({ id, event, keys }) => ({ id, event, keys: [...keys] }));
    if (!watches.length && !wakes.length) return;
    for (const key of older) save("retire", { key });
    save("take", { from, watches, wakes });
  };

  /** With this record the session keeps its key when its file moves, or when the machine gets another name. */
  const savePlace = () => {
    if (!home || !address) return;
    try {
      const file = fileMark(nonEmptyString(manager?.getSessionFile?.())); // Pi makes the file with the first prompt.
      if (file && file !== home.mark && persist("place", { session: hubKey, place: home.place, file })) home.mark = file;
    } catch (err) {
      reportError(err);
    }
  };

  /**
   * Without a word, the agent waits for answers that go to the address that this session left. The next start knows its own
   * key and would say nothing, so the file says what the agent did not hear yet.
   */
  const tellLeft = async () => {
    if (!notice) return;
    const { left, isSaved } = notice;
    const at = home;
    notice = null;
    try {
      if (isSaved && !untold(savedRecords(), hubKey)) return; // Another window said it.
      const canTell = isSaved || persist("untold", { session: hubKey, ...left });
      const [why, where] = left.isSame
        ? [`After its file or the host name changed, an earlier version of Postbox gave this session the address ${address}.`, "do not come here"]
        : [`Nothing shows that this session file is the original and not a copy, so this session has the address ${address} now.`, "go to the original session"];
      try {
        await pi.sendMessage?.({
          customType: REPLY_TYPE, display: true, details: {},
          content: `[Postbox] ${why} Messages to ${left.address}, and the answers to what was published from there, ${where}. If you still need such an answer, publish your question again.`,
        }, { triggerTurn: false });
      } catch (err) {
        if (home === at) notice = { left, isSaved: canTell }; // The agent hears it after its next run.
        throw err;
      }
      if (canTell && home === at) persist("told", { session: hubKey });
    } catch (err) {
      reportError(err);
    }
  };

  const resetJournal = (head) => {
    lastCtx?.ui?.notify?.("The Postbox hub has a new or restored database.", "warning");
    if (persist("reset", { head })) {
      transitionVolatile(volatile, ledger, { op: "reset" });
      flushForum();
    }
  };

  /**
   * Ask the hub for the address of this session, then listen there. It runs at the start, and again when the
   * hub says that this window does not have its address: after an outage, or when the hub has a new database.
   * Whatever stops it, a timer starts the next try. So a session that runs listens, or it has a timer.
   */
  const join = () => (joining ??= connect().catch((err) => {
    stopWatcher();
    reportError(err);
    return "Failed";
  }).then((/** @type {"Listens" | "Waits" | "Failed"} */ result) => {
    joining = null;
    clearTimeout(joinTimer);
    joinTimer = null;
    if (closed) return;
    identityRecovery?.retry();
    joinFailures = result === "Failed" ? joinFailures + 1 : 0;
    if (result === "Listens") return joinErrors.clear();
    joinTimer = setTimeout(join, computeBackoffDelay(Math.max(1, joinFailures), JOIN_RETRY));
    joinTimer.unref?.();
  }));
  /**
   * The hub refused the address, or another window left its work. A stream tells the hub that this window knows what it
   * has. Between a claim and its answer it does not, so there is no stream until `connect` has the answer.
   */
  const rejoin = () => {
    if (!joining) stopWatcher();
    return join();
  };

  async function connect() {
    const automatic = Boolean(client.window);
    let registration = null;
    let result = "Listens";
    try {
      registration = await client.register({
        ...lastRegisterInfo,
        name: client.peer ?? client.principal,
        forum_listening: canRecoverForum(),
        ...(hubKey && {
          session: {
            session: hubKey,
            last: savedAddresses(savedRecords(), hubKey),
            ...(automatic && { window: client.window, ...(address && { current: address }) }),
          },
        }),
      });
    } catch (err) {
      if (closed) return result;
      // The last window of the session can still come back. The hub answers late, when the doubt can be over.
      const msg = err instanceof Error ? err.message : String(err);
      result = err?.status === 503 && msg.includes("address_in_doubt") ? "Waits" : "Failed";
      if (result === "Waits") {
        const text = "Postbox waits up to 35 seconds for the last window of this session.";
        if (!address && !isShown(text)) lastCtx?.ui?.notify?.(text, "info");
      } else if (!isShown(msg)) {
        if (typeof options.onError === "function") options.onError(err);
        else lastCtx?.ui?.notify?.(`Postbox peer registration failed: ${msg}`, "warning");
      }
      if (address) stopWatcher(); // As in rejoin().
      if (address || watcher || err?.status === 409) return result; // After 409 a window has this name.
      if (!client.window) result = "Listens"; // It has its name also without the hub, and joins when the stream is live.
    }
    if (closed) return result;
    const { hold } = registration ?? {};
    const self = nonEmptyString(client.peer) ?? nonEmptyString(client.principal);
    sessionStarted = true;
    const start = validSeq(registration?.event_seq);
    if (registration) takeAddress(self, hold, start);
    exportParentPeerEnv();

    let wakeAgent = self;
    if (typeof client.whoami === "function") {
      try {
        const me = await client.whoami();
        wakeAgent = nonEmptyString(me?.principal_id) ?? nonEmptyString(client.canonicalPrincipal) ?? wakeAgent;
      } catch (err) {
        // A legacy local daemon has no namespaced identities. A failed hub
        // lookup, however, must not authorize any handoff until we verify it.
        if (err?.status !== 404 || usesHttpPresence(client)) {
          wakeAgent = null;
          reportError(err);
        }
      }
    }

    if (closed) return result;

    const selfIdentities = [...new Set(
      [wakeAgent, client.peer, client.principal].filter(
        (v) => typeof v === "string" && v.length > 0,
      ),
    )];
    stopWatcher();
    watcherIdToKey.clear();
    // The stream has the events of every thread, so it starts at the head of the hub. Each
    // subscription replays its own events from the position that this session saved.
    watcher = client.createWatcher({
      initialCursor: start === null ? null : String(start),
      selfPrincipal: selfIdentities.length > 1 ? selfIdentities : (selfIdentities[0] ?? null),
    });
    watcher.on("replay_error", reportError);
    watcher.on("cursor_reset", resetJournal);
    watcher.on("address_lost", rejoin);
    watcher.on("state", (state) => {
      if (state.kind === "Live" && !registration) void join();
    });
    watcher.on("wake", (ev, cursor) => {
      if (typeof ev?.thread_id === "string") inboxFeed.notify(ev.thread_id, ev.seq, eventSeconds(ev));
      if (typeof options.onWake === "function") {
        options.onWake(ev, cursor);
      }
    });
    watcher.on("reply", (ev, sub) => {
      handleReply(ev, sub);
    });
    watcher.on("ask_failed", (ev) => {
      if (selfIdentities.some((id) => askerMatchesPrincipal(ev?.asker, id))) {
        handleReply(ev, null);
      }
    });
    if (typeof watcher.subscribe === "function") {
      // An old peer name may now belong to another session. Do not subscribe to it again.
      for (const rec of ledger.active.values()) {
        if (rec.auto && rec.target.peer !== self) persist("retire", { key: rec.key });
      }
      // Establish a baseline before exposing waits, even on a completely quiet stream.
      const head = typeof watcher.fetchHeadSeq === "function" ? await watcher.fetchHeadSeq() : null;
      if (closed) return result;
      if (address) {
        const inboxKey = `auto-peer:${address}`;
        const position = () => maxSeq(ledger.active.get(inboxKey)?.lastSeq ?? null, ledger.cursorAt === address ? savedCursor() : null);
        // The numbers of another database mean nothing here. A lower head is a restored backup.
        if (hold && ledger.journal && ledger.journal !== hold.journal) resetJournal(0);
        else if (hold && start !== null && position() > start) resetJournal(start);
        attachInbox({
          key: inboxKey,
          target: normalizeSubscriptionTarget({
            kind: "peer", peer: address, wake_agent: wakeAgent, forum_listening: forumListening,
          }),
          since: hold ? maxSeq(position(), hold.since) : (start ?? head),
          once: false,
          auto: true,
          ...(hold && { session: hubKey, journal: hold.journal }),
        }, selfIdentities);
        if (hold) savePlace();
        if (hold && client.window) {
          const saved = untold(records, hubKey);
          if (home?.left) notice = { left: home.left, isSaved: false };
          else if (saved) notice = { left: saved, isSaved: true };
          if (home) home.left = null;
          void tellLeft();
        }
      }
      for (const rec of [...ledger.active.values()]) await bindOldWatch(rec, manager?.getEntries?.() ?? manager?.getBranch?.(), head);
      if (closed) return result;
      const attached = new Set(watcherIdToKey.values());
      for (const rec of ledger.active.values()) {
        if (!rec.auto && !attached.has(rec.key)) attachToWatcher({ ...rec, since: rec.lastSeq ?? savedCursor() });
      }
      while (pendingSubscriptions.length) {
        const [spec] = pendingSubscriptions;
        spec.since ??= head;
        startWatch(spec);
        pendingSubscriptions.shift();
      }
      enqueue(...saved.splice(0)); // After the check of the old watches: an approval that nobody can prove is no message.
      flushForum();
    }
    watcher.start();
    return result;
  }

  pi.on("session_start", async (_event, ctx) => {
    const live = ctx?.mode !== "print" && ctx?.mode !== "json";
    if (!live) return;
    closed = false;
    lastCtx = ctx ?? null;
    const sm = ctx?.sessionManager;
    sessionId =
      typeof sm?.getSessionId === "function" ? (nonEmptyString(sm.getSessionId()) ?? null) : null;
    ledger = restoreSubscriptionLedger([], sessionId);
    volatile = createVolatileWakeState();
    records = [];
    address = hubKey = home = notice = null;
    manager = sm ?? null;
    forumListening = false;
    if (sessionId !== null) {
      try {
        const entries = sm.getEntries?.() ?? sm.getBranch?.();
        loadRecords();
        home = identify(records, sessionId, nonEmptyString(sm.getSessionFile?.()));
        hubKey = home.key;
        // A pickup promises recoverable dispatch, not just an in-memory queue.
        forumListening = Array.isArray(entries) && typeof pi.appendEntry === "function" &&
          typeof pi.sendMessage === "function" &&
          (typeof sm.getSessionFile !== "function" || nonEmptyString(sm.getSessionFile()) !== null);
      } catch (err) {
        reportError(err);
      }
    }
    if (typeof client.setHarness === "function" && !client.harness) {
      client.setHarness("pi");
    }
    // Several windows can use a name that the user chose, so only a name from the hub has a window.
    const automatic = hubKey !== null && client.hasExplicitPeer === false && usesHttpPresence(client);
    client.window = automatic ? options.window ?? WINDOW : null;

    exportParentPeerEnv();
    await refreshTabLabelBounded(ctx);
    if (closed) return;
    syncSessionDisplayName(ctx, { sendHeartbeat: false });
    syncSessionModel(ctx, { sendHeartbeat: false });

    const currentPeer = nonEmptyString(client.peer) ?? client.principal;
    lastRegisterInfo = {
      id: currentPeer,
      name: currentPeer,
      machine: os.hostname(),
      cwd: ctx?.cwd ?? process.cwd(),
      harness: nonEmptyString(client.harness) ?? "pi",
      ...(client.displayName ? { displayName: client.displayName } : {}),
      ...(client.model ? { model: client.model } : {}),
    };
    await join();
    if (closed) return;

    clearHeartbeat();
    const isHttpHub = usesHttpPresence(client);
    if (isHttpHub || identityRecovery) {
      heartbeatTimer = setInterval(() => {
        if (closed) return;
        if (!isHttpHub && !identityRecovery) return clearHeartbeat();
        identityRecovery?.retry();
        if (!isHttpHub) return;
        syncSessionDisplayName(lastCtx, { sendHeartbeat: false });
        syncSessionModel(lastCtx, { sendHeartbeat: false });
        sendPeerHeartbeat();
        // The tab read runs beside the heartbeat unless POSTBOX_NAME or sessionName overrides it.
        if (!isTabLabelOverridden(lastCtx)) {
          refreshTabLabel(lastCtx)
            .then(() => {
              if (!closed) syncSessionDisplayName(lastCtx, { sendHeartbeat: true });
            })
            .catch(reportError);
        }
      }, heartbeatIntervalMs);
      if (typeof heartbeatTimer.unref === "function") {
        heartbeatTimer.unref();
      }
    }
  });

  try {
    pi.on("model_select", (event, ctx) => {
      if (ctx) {
        lastCtx = ctx;
      }
      syncSessionModel(event?.model ?? ctx?.model ?? event, { sendHeartbeat: true });
    });
  } catch (err) {
    if (process.env.POSTBOX_DEBUG === "1") {
      process.stderr.write(`[postbox] model_select hook unavailable: ${err instanceof Error ? err.name : String(err)}\n`);
    }
  }

  for (const hookName of ["before_agent_start", "turn_start"]) {
    try {
      pi.on(hookName, (event, ctx) => {
        if (hookName === "before_agent_start") messageTool.add(ctx);
        // A different trigger can win before the idle check observes a failed start.
        if (hookName === "before_agent_start" && preparing && event?.messageType) {
          const id = preparing.forum?.id ?? preparing.id;
          const own = event.messageType === "custom" && event.message?.customType === REPLY_TYPE &&
            event.message.details?.sessionId === sessionId && event.message.details.id === id;
          if (own) transitionRun("Preparing", preparing);
          else if (run === "Preparing") retrySend(ledger, preparing, new Error("Pi started another turn before the Postbox turn."));
        }
        const nameChanged = syncSessionDisplayName(ctx, { sendHeartbeat: false });
        const modelChanged = syncSessionModel(ctx, { sendHeartbeat: false });
        if ((nameChanged || modelChanged) && !closed && sessionStarted) {
          if (usesHttpPresence(client)) {
            sendPeerHeartbeat();
          }
        }
      });
    } catch (err) {
      if (process.env.POSTBOX_DEBUG === "1") {
        process.stderr.write(`[postbox] ${hookName} hook unavailable: ${err instanceof Error ? err.name : String(err)}\n`);
      }
    }
  }

  pi.on("session_shutdown", async () => {
    stopEventPosts?.();
    closed = true;
    sessionStarted = false;
    lastCtx = null;
    restoreParentPeerEnv();
    clearHeartbeat();
    clearTimeout(joinTimer);
    joinTimer = null;
    clearTimeout(forumTimer);
    forumTimer = null;
    clearTimeout(heldTimer);
    heldTimer = null;
    held.clear();
    sendSucceeded();
    unread = false;
    transitionRun("Idle");
    const shutdownPeer = nonEmptyString(client.peer) ?? nonEmptyString(client.principal);
    let inboxSubId = null;
    if (shutdownPeer) {
      const autoKey = `auto-peer:${shutdownPeer}`;
      for (const [subId, key] of watcherIdToKey.entries()) {
        if (key === autoKey) {
          inboxSubId = subId;
          break;
        }
      }
    }
    const lastCursor =
      watcher && typeof watcher.safeCursor === "function"
        ? watcher.safeCursor(inboxSubId)
        : (watcher && typeof watcher.cursor === "string" ? watcher.cursor : null);
    pendingSubscriptions.length = 0;
    watcherIdToKey.clear();
    stopWatcher();
    await eventPosts.close(); // Before the disconnect, so the hub still knows who posts.

    if (address) persist("cursor", { cursor: lastCursor }); // Before the next window can have the address.
    if (usesHttpPresence(client) && typeof client.disconnect === "function") {
      try {
        await client.disconnect({ peer: shutdownPeer });
      } catch (err) {
        if (process.env.POSTBOX_DEBUG === "1") {
          process.stderr.write(`[postbox] shutdown disconnect failed: ${err?.code ?? err?.status ?? (err instanceof Error ? err.name : "error")}\n`);
        }
      }
    }

    ledger = restoreSubscriptionLedger([], null);
    volatile = createVolatileWakeState();
    client.close();
  });

  return {
    client,
    subscribeReply,
    syncSessionDisplayName,
    syncSessionModel,
    getWatcher: () => watcher,
  };
}
