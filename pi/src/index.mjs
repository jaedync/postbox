import os from "node:os";

import {
  PostboxClient,
  deriveSessionDisplayName,
  extractModelName,
  normalizeSubscriptionTarget,
} from "./client.mjs";
import { openInboxOverlay } from "./inbox_tui.mjs";
import { createPostboxTools } from "./tools.mjs";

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

function formatSenderLabel(ev) {
  if (ev?.via === "human") {
    return "Owner (via: human)";
  }
  const handle = nonEmptyString(ev?.actor_handle) ?? nonEmptyString(ev?.from_handle);
  if (handle) {
    return handle;
  }
  return shortPeerName(ev?.from ?? ev?.actor ?? ev?.principal_id);
}

function isEmptyAnswerValue(value) {
  if (value === null || value === undefined) return true;
  if (typeof value === "string") return value.trim().length === 0;
  if (Array.isArray(value)) return value.length === 0;
  return false;
}

function formatAnswerValue(value) {
  if (typeof value === "string") return value.trim();
  if (typeof value === "boolean" || typeof value === "number") return String(value);
  if (Array.isArray(value)) {
    const items = value
      .filter((item) => !isEmptyAnswerValue(item))
      .map((item) => formatAnswerValue(item));
    return items.length > 0 ? items.join(", ") : "(empty)";
  }
  if (value && typeof value === "object") {
    const parts = Object.entries(value)
      .filter(([, v]) => !isEmptyAnswerValue(v))
      .map(([k, v]) => `${k}=${formatAnswerValue(v)}`);
    return parts.length > 0 ? parts.join(", ") : "(empty)";
  }
  return "(empty)";
}

function formatFormAnswerLines(answers) {
  if (!answers || typeof answers !== "object" || Array.isArray(answers)) {
    return ["- (empty)"];
  }
  const entries = Object.entries(answers);
  if (entries.length === 0) {
    return ["- (empty)"];
  }
  const nonEmptyLines = [];
  for (const [field, value] of entries) {
    if (isEmptyAnswerValue(value)) continue;
    nonEmptyLines.push(`- ${field}: ${formatAnswerValue(value)}`);
  }
  if (nonEmptyLines.length > 0) {
    return nonEmptyLines;
  }
  return entries.map(([field]) => `- ${field}: (empty)`);
}

/**
 * Format a clean, human-readable follow-up summary for a matched Postbox reply event.
 *
 * @param {Record<string, unknown>} ev
 */
export function formatReplySummary(ev) {
  const kind = nonEmptyString(ev?.kind) ?? "event";
  const seq = typeof ev?.seq === "number" ? ev.seq : "?";
  switch (kind) {
    case "form_answered": {
      const sender = formatSenderLabel(ev);
      const via = nonEmptyString(ev?.via);
      const trustLabel = via === "human" || !via ? sender : `${sender} (via: ${via})`;
      const meta = [];
      if (nonEmptyString(ev?.artifact_id)) meta.push(`artifact: ${ev.artifact_id}`);
      if (nonEmptyString(ev?.thread_id)) meta.push(`thread: ${ev.thread_id}`);
      if (typeof ev?.server_rev === "number") meta.push(`rev ${ev.server_rev}`);
      meta.push(`#${seq}`);
      const header = `Postbox form answered by ${trustLabel} [${meta.join(", ")}]`;
      const lines = formatFormAnswerLines(ev?.answers);
      return [header, ...lines].join("\n");
    }
    case "thread_reply": {
      const sender = formatSenderLabel(ev);
      const threadId = nonEmptyString(ev?.thread_id) ?? "?";
      const body = typeof ev?.body === "string" ? ev.body.trim() : "";
      const header = `Reply from ${sender} on thread ${threadId} [#${seq}]`;
      return body.length > 0 ? `${header}:\n${body}` : header;
    }
    case "ask_replied": {
      const sender = nonEmptyString(ev?.from_handle) ?? nonEmptyString(ev?.actor_handle) ?? shortPeerName(ev?.from);
      const askId = nonEmptyString(ev?.ask_id) ?? "?";
      const reply = typeof ev?.reply === "string" ? ev.reply.trim() : "";
      return `Ask ${askId} replied by ${sender} [#${seq}]: ${reply}`;
    }
    case "ask_failed": {
      const askId = nonEmptyString(ev?.ask_id) ?? "?";
      const target = shortPeerName(ev?.target);
      const reason = nonEmptyString(ev?.reason) ?? "unknown";
      const cycleSuffix =
        Array.isArray(ev?.cycle) && ev.cycle.length > 0
          ? ` (cycle: ${ev.cycle.map((node) => shortPeerName(node)).join(" -> ")})`
          : "";
      return `Postbox ask ${askId} to ${target} failed: ${reason}${cycleSuffix} [#${seq}]`;
    }
    case "artifact_reviewed": {
      const sender = formatSenderLabel(ev);
      const via = nonEmptyString(ev?.via);
      const trustLabel = via === "human" || !via ? sender : `${sender} (via: ${via})`;
      const aid = nonEmptyString(ev?.artifact_id) ?? "?";
      const action = nonEmptyString(ev?.action) ?? "reviewed";
      const threadPart = nonEmptyString(ev?.thread_id) ? `, thread: ${ev.thread_id}` : "";
      const summary = typeof ev?.summary === "string" ? ev.summary.trim() : "";
      const header = `Artifact ${aid} ${action} by ${trustLabel} [#${seq}${threadPart}]`;
      return summary.length > 0 ? `${header}: ${summary}` : header;
    }
    case "peer_message": {
      const sender = nonEmptyString(ev?.from_handle) ?? nonEmptyString(ev?.actor_handle) ?? shortPeerName(ev?.from);
      const text = typeof ev?.text === "string" ? ev.text.trim() : "";
      const meta = [];
      if (nonEmptyString(ev?.thread_id)) meta.push(`thread: ${ev.thread_id}`);
      meta.push(`#${seq}`);
      const firstLine = `Message from ${sender}: ${text} [${meta.join(", ")}]`;
      const askId = nonEmptyString(ev?.ask_id);
      if (askId) {
        return `${firstLine}\nReply with postbox_reply(ask_id: "${askId}")`;
      }
      return firstLine;
    }
    default:
      return `[Postbox event #${seq}] ${kind}`;
  }
}

const DEFAULT_HEARTBEAT_INTERVAL_MS = 20_000;
const MAX_SEEN_FAILURE_SEQS = 512;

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
 * - All 14 Postbox tools (fast peer RPC, durable threads & GTD, human approvals, artifacts, and reactive reply subscriptions).
 * - `/inbox` slash command opening the GTD TUI overlay.
 * - `session_start` / `session_shutdown` lifecycle hooks for peer registration, periodic heartbeats, graceful disconnect, SSE wake delivery, and reactive follow-up turns.
 *
 * @param {{ registerTool: Function, registerCommand: Function, on: Function, sendMessage?: Function, sendUserMessage?: Function }} pi
 * @param {{ client?: PostboxClient, heartbeatIntervalMs?: number, onWake?: Function, onReply?: Function, onError?: Function }} [options]
 */
export default function registerPostboxExtension(pi, options = {}) {
  const client = options.client ?? new PostboxClient();
  const heartbeatIntervalMs =
    typeof options.heartbeatIntervalMs === "number" && options.heartbeatIntervalMs > 0
      ? options.heartbeatIntervalMs
      : DEFAULT_HEARTBEAT_INTERVAL_MS;
  let watcher = null;
  let heartbeatTimer = null;
  let closed = false;
  let sessionStarted = false;
  let lastCtx = null;
  let lastRegisterInfo = null;
  let savedParentEnv = null;
  const seenFailureSeqs = new Set();
  /** @type {{ target: Record<string, unknown>, since: number | null, once: boolean }[]} */
  const pendingSubscriptions = [];

  const exportParentPeerEnv = () => {
    if (savedParentEnv === null) {
      savedParentEnv = {
        peer: process.env.POSTBOX_PARENT_PEER,
        harness: process.env.POSTBOX_PARENT_HARNESS,
      };
    }
    const parentPeer = nonEmptyString(client.peer) ?? nonEmptyString(client.principal);
    if (parentPeer) {
      process.env.POSTBOX_PARENT_PEER = parentPeer;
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
    };
    const activeName = displayNameOverride ?? client.displayName;
    if (activeName) {
      payload.displayName = activeName;
    }
    const activeModel = modelOverride ?? client.model;
    if (activeModel) {
      payload.model = activeModel;
    }
    void Promise.resolve(hbFn(payload)).catch((err) => {
      if (err?.status === 403 && !closed && lastRegisterInfo && typeof client.register === "function") {
        void client.register(lastRegisterInfo).catch(() => {});
        return;
      }
      if (typeof options.onError === "function") {
        options.onError(err);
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
      const isHttpHub =
        typeof client.usesHttpTransport === "function" ? client.usesHttpTransport() : true;
      if (isHttpHub) {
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
      const isHttpHub =
        typeof client.usesHttpTransport === "function" ? client.usesHttpTransport() : true;
      if (isHttpHub) {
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
    if (watcher) {
      watcher.stop();
      watcher = null;
    }
  };

  const handleReply = (ev, sub) => {
    if (ev?.kind === "ask_failed" && typeof ev.seq === "number") {
      if (seenFailureSeqs.has(ev.seq)) {
        return;
      }
      seenFailureSeqs.add(ev.seq);
      if (seenFailureSeqs.size > MAX_SEEN_FAILURE_SEQS) {
        const oldest = seenFailureSeqs.values().next().value;
        if (oldest !== undefined) seenFailureSeqs.delete(oldest);
      }
    }
    if (typeof options.onReply === "function") {
      options.onReply(ev, sub);
    }
    if (typeof pi.sendUserMessage === "function") {
      const summary = formatReplySummary(ev);
      pi.sendUserMessage(summary, { deliverAs: "followUp" });
    }
    if (
      (ev?.kind === "form_answered" || ev?.kind === "thread_reply") &&
      typeof ev.thread_id === "string" &&
      ev.thread_id.trim().length > 0 &&
      typeof client.ackDelivery === "function"
    ) {
      void Promise.resolve(
        client.ackDelivery(
          ev.thread_id,
          "picked_up",
          typeof ev.artifact_id === "string" ? ev.artifact_id : null,
        ),
      ).catch(() => {
        // Best-effort delivery acknowledgement; never disrupt follow-up delivery.
      });
    }
  };

  const subscribeReply = ({ target, since = null, once = true }) => {
    const normalized = normalizeSubscriptionTarget(target);
    if (watcher && typeof watcher.subscribe === "function") {
      return watcher.subscribe({ target: normalized, since, once });
    }
    const spec = { target: normalized, since, once };
    pendingSubscriptions.push(spec);
    return {
      id: `pending-${pendingSubscriptions.length}`,
      target: normalized,
      since,
      once,
      state: Object.freeze({ phase: "Active", lastSeq: since }),
      unsubscribe() {
        const idx = pendingSubscriptions.indexOf(spec);
        if (idx !== -1) pendingSubscriptions.splice(idx, 1);
        return idx !== -1;
      },
    };
  };

  for (const tool of createPostboxTools(client, { subscribeReply })) {
    pi.registerTool(tool);
  }

  pi.registerCommand("inbox", {
    description: "Open the Postbox /inbox GTD TUI overlay",
    handler: async (_args, ctx) => {
      await openInboxOverlay(ctx?.ui, client);
    },
  });

  pi.on("session_start", async (_event, ctx) => {
    const live = ctx?.mode !== "print" && ctx?.mode !== "json";
    if (!live) return;
    closed = false;
    lastCtx = ctx ?? null;
    if (typeof client.setHarness === "function" && !client.harness) {
      client.setHarness("pi");
    }
    exportParentPeerEnv();
    syncSessionDisplayName(ctx, { sendHeartbeat: false });
    syncSessionModel(ctx, { sendHeartbeat: false });

    const registerInfo = {
      id: client.principal,
      name: client.principal,
      machine: os.hostname(),
      cwd: ctx?.cwd ?? process.cwd(),
      harness: nonEmptyString(client.harness) ?? "pi",
      ...(client.displayName ? { displayName: client.displayName } : {}),
      ...(client.model ? { model: client.model } : {}),
    };
    lastRegisterInfo = registerInfo;

    try {
      await client.register(registerInfo);
    } catch (err) {
      if (typeof options.onError === "function") {
        options.onError(err);
      } else if (typeof ctx?.ui?.notify === "function") {
        const msg = err instanceof Error ? err.message : String(err);
        ctx.ui.notify(`Postbox peer registration failed: ${msg}`, "warning");
      }
    }

    if (closed) return;
    exportParentPeerEnv();
    sessionStarted = true;

    if (typeof client.whoami === "function") {
      try {
        await client.whoami();
      } catch {
        // Older local daemons without /api/me remain supported.
      }
    }

    if (closed) return;

    const selfIdentities = [...new Set(
      [client.canonicalPrincipal, client.peer, client.principal].filter(
        (v) => typeof v === "string" && v.length > 0,
      ),
    )];
    stopWatcher();
    watcher = client.createWatcher({
      selfPrincipal: selfIdentities.length > 1 ? selfIdentities : (selfIdentities[0] ?? null),
    });
    watcher.on("wake", (ev, cursor) => {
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
    const autoPeerTarget = nonEmptyString(client.peer) ?? nonEmptyString(client.principal);
    if (autoPeerTarget && typeof watcher.subscribe === "function") {
      watcher.subscribe({
        target: { kind: "peer", peer: autoPeerTarget },
        since: null,
        once: false,
      });
    }
    while (pendingSubscriptions.length > 0) {
      const next = pendingSubscriptions.shift();
      if (next && typeof watcher.subscribe === "function") {
        watcher.subscribe(next);
      }
    }
    watcher.start();

    clearHeartbeat();
    const isHttpHub = typeof client.usesHttpTransport === "function" ? client.usesHttpTransport() : true;
    if (isHttpHub) {
      heartbeatTimer = setInterval(() => {
        if (closed) return;
        syncSessionDisplayName(lastCtx, { sendHeartbeat: false });
        syncSessionModel(lastCtx, { sendHeartbeat: false });
        sendPeerHeartbeat();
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
  } catch {
    // Guard safely for minimal Pi hosts that do not expose model_select.
  }

  for (const hookName of ["before_agent_start", "turn_start"]) {
    try {
      pi.on(hookName, (_event, ctx) => {
        const nameChanged = syncSessionDisplayName(ctx, { sendHeartbeat: false });
        const modelChanged = syncSessionModel(ctx, { sendHeartbeat: false });
        if ((nameChanged || modelChanged) && !closed && sessionStarted) {
          const isHttpHub =
            typeof client.usesHttpTransport === "function" ? client.usesHttpTransport() : true;
          if (isHttpHub) {
            sendPeerHeartbeat();
          }
        }
      });
    } catch {
      // Guard safely for minimal Pi hosts that only expose session_start/session_shutdown.
    }
  }

  pi.on("session_shutdown", async () => {
    closed = true;
    sessionStarted = false;
    lastCtx = null;
    restoreParentPeerEnv();
    clearHeartbeat();
    pendingSubscriptions.length = 0;
    stopWatcher();
    const isHttpHub = typeof client.usesHttpTransport === "function" ? client.usesHttpTransport() : true;
    if (isHttpHub && typeof client.disconnect === "function") {
      try {
        await client.disconnect({ peer: client.peer ?? client.principal });
      } catch {
        // Best-effort disconnect when shutting down or when daemon is already stopped.
      }
    }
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
