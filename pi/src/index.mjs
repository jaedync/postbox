import os from "node:os";

import {
  PostboxClient,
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
  deriveSessionPeerAddress,
  encodeTarget,
  isRemoteBaseUrl,
  loadSavedCredentials,
  matchesSubscriptionTarget,
  normalizeSubscriptionTarget,
  resolveClientConfig,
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

/**
 * Format a concise factual follow-up summary for a matched Postbox reply event.
 *
 * @param {Record<string, unknown>} ev
 */
export function formatReplySummary(ev) {
  const kind = typeof ev?.kind === "string" ? ev.kind : "event";
  const seq = typeof ev?.seq === "number" ? ev.seq : "?";
  switch (kind) {
    case "form_answered":
      return `[Postbox reply #${seq}] Form ${ev.artifact_id} answered (via: ${ev.via}, rev ${ev.server_rev}): ${JSON.stringify(ev.answers ?? {})}`;
    case "thread_reply":
      return `[Postbox reply #${seq}] Thread ${ev.thread_id} reply from ${ev.actor} (via: ${ev.via}): ${ev.body}`;
    case "ask_replied":
      return `[Postbox reply #${seq}] Ask ${ev.ask_id} replied by ${ev.from}: ${ev.reply}`;
    case "ask_failed": {
      const cycleSuffix =
        Array.isArray(ev.cycle) && ev.cycle.length > 0
          ? ` (cycle: ${ev.cycle.join(" -> ")})`
          : "";
      return `Postbox ask ${ev.ask_id} to ${ev.target} failed: ${ev.reason}${cycleSuffix} [seq #${seq}]`;
    }
    case "artifact_reviewed":
      return `[Postbox reply #${seq}] Artifact ${ev.artifact_id} ${ev.action} (via: ${ev.via}): ${ev.summary}`;
    case "peer_message":
      return `[Postbox reply #${seq}] Message from ${ev.from} to ${ev.to}: ${ev.text}`;
    default:
      return `[Postbox reply #${seq}] ${kind}: ${JSON.stringify(ev)}`;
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
  let lastRegisterInfo = null;
  const seenFailureSeqs = new Set();
  /** @type {{ target: Record<string, unknown>, since: number | null, once: boolean }[]} */
  const pendingSubscriptions = [];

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

    const registerInfo = {
      id: client.principal,
      name: client.principal,
      machine: os.hostname(),
      cwd: ctx?.cwd ?? process.cwd(),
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
        if (closed || typeof client.heartbeat !== "function") return;
        void client.heartbeat({ peer: client.peer ?? client.principal }).catch((err) => {
          if (err?.status === 403 && !closed && lastRegisterInfo && typeof client.register === "function") {
            void client.register(lastRegisterInfo).catch(() => {});
            return;
          }
          if (typeof options.onError === "function") {
            options.onError(err);
          }
        });
      }, heartbeatIntervalMs);
      if (typeof heartbeatTimer.unref === "function") {
        heartbeatTimer.unref();
      }
    }
  });

  pi.on("session_shutdown", async () => {
    closed = true;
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
    getWatcher: () => watcher,
  };
}
