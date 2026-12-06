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
  defaultSocketPath,
  encodeTarget,
  matchesSubscriptionTarget,
  normalizeSubscriptionTarget,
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
    case "artifact_reviewed":
      return `[Postbox reply #${seq}] Artifact ${ev.artifact_id} ${ev.action} (via: ${ev.via}): ${ev.summary}`;
    case "peer_message":
      return `[Postbox reply #${seq}] Message from ${ev.from} to ${ev.to}: ${ev.text}`;
    default:
      return `[Postbox reply #${seq}] ${kind}: ${JSON.stringify(ev)}`;
  }
}

/**
 * Pi extension entrypoint for Postbox.
 *
 * Registers:
 * - All 14 Postbox tools (fast peer RPC, durable threads & GTD, human approvals, artifacts, and reactive reply subscriptions).
 * - `/inbox` slash command opening the GTD TUI overlay.
 * - `session_start` / `session_shutdown` lifecycle hooks for peer registration, SSE wake delivery, and reactive follow-up turns.
 *
 * @param {{ registerTool: Function, registerCommand: Function, on: Function, sendMessage?: Function, sendUserMessage?: Function }} pi
 * @param {{ client?: PostboxClient, onWake?: Function, onReply?: Function, onError?: Function }} [options]
 */
export default function registerPostboxExtension(pi, options = {}) {
  const client = options.client ?? new PostboxClient();
  let watcher = null;
  /** @type {{ target: Record<string, unknown>, since: number | null, once: boolean }[]} */
  const pendingSubscriptions = [];

  const handleReply = (ev, sub) => {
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

    try {
      await client.register({
        id: client.principal,
        name: client.principal,
        machine: os.hostname(),
        cwd: ctx?.cwd ?? process.cwd(),
      });
    } catch (err) {
      if (typeof options.onError === "function") {
        options.onError(err);
      } else if (typeof ctx?.ui?.notify === "function") {
        const msg = err instanceof Error ? err.message : String(err);
        ctx.ui.notify(`Postbox peer registration failed: ${msg}`, "warning");
      }
    }

    watcher = client.createWatcher({ selfPrincipal: client.principal });
    watcher.on("wake", (ev, cursor) => {
      if (typeof options.onWake === "function") {
        options.onWake(ev, cursor);
      }
    });
    watcher.on("reply", (ev, sub) => {
      handleReply(ev, sub);
    });
    while (pendingSubscriptions.length > 0) {
      const next = pendingSubscriptions.shift();
      if (next && typeof watcher.subscribe === "function") {
        watcher.subscribe(next);
      }
    }
    watcher.start();
  });

  pi.on("session_shutdown", () => {
    pendingSubscriptions.length = 0;
    if (watcher) {
      watcher.stop();
      watcher = null;
    }
    client.close();
  });

  return {
    client,
    subscribeReply,
    getWatcher: () => watcher,
  };
}
