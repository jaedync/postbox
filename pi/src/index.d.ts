import type { PostboxClient, PostboxWatcher, ReplySubscriptionHandle, SubscriptionTarget } from "./client.d.ts";
import type { WakeableEvent } from "./connection.d.ts";
import type { PiToolDefinition } from "./tools.d.ts";

export * from "./connection.d.ts";
export * from "./client.d.ts";
export * from "./inbox_tui.d.ts";
export * from "./tools.d.ts";

export function formatReplySummary(ev: Record<string, unknown>): string;

/** Session entry type for durable, per-session reply subscriptions. */
export const SUBSCRIPTION_ENTRY_TYPE: "postbox-subscription";

export interface RestoredSubscription {
  readonly key: string;
  readonly target: Record<string, unknown>;
  readonly since: number | null;
  readonly once: boolean;
  lastSeq: number | null;
  readonly auto: boolean;
}

export interface PendingWake {
  readonly phase: "Pending" | "InTurn";
  readonly id: string;
  readonly event: Record<string, unknown> & { seq: number };
  readonly keys: Set<string>;
  readonly forum?:
    | { readonly phase: "Waiting"; readonly at: number }
    | {
        readonly phase: "AwaitingPickup" | "PickingUp";
        readonly id: string;
        readonly seqs: readonly number[];
        readonly ids: readonly string[];
        readonly attempt: number;
        readonly due: number;
      }
    | { readonly phase: "Ready" | "Queued" | "Interrupted" | "Retained"; readonly id: string; readonly seqs: readonly number[] };
}

/** Fold this session's subscription entries (add | pending | batch | pickup | consume | delivered | reset | retire | cancel | cursor). Pure. */
export function restoreSubscriptionLedger(
  entries: readonly unknown[],
  sessionId: string | null,
): {
  active: Map<string, RestoredSubscription>;
  pending: Map<number, PendingWake>;
  delivered: Set<number>;
  skipped: Set<number>;
  cancelled: Set<string>;
  cursor: string | null;
  release: { at: number; peer: string } | null;
};

/** Fail-closed check: may a restarted session replay peer messages sent to its name while away? */
export function decidePeerReplay(input: {
  release: { at: number; peer: string } | null;
  currentPeer: string | null;
  peers: readonly unknown[] | null;
}): "replay" | "deny";

export interface PiExtensionApi {
  registerTool(tool: PiToolDefinition): void;
  registerCommand(
    name: string,
    spec: {
      description: string;
      handler: (args: string, ctx?: { ui?: { custom?: Function; notify?: Function }; cwd?: string; mode?: string }) => Promise<void> | void;
    },
  ): void;
  on(event: string, handler: (...args: unknown[]) => unknown): void;
  /** The bus between extensions: `postbox:post`, `message:route` and `message:host`. */
  readonly events?: {
    on(event: string, handler: (data: unknown) => unknown): (() => void) | void;
    emit(event: string, data: unknown): void;
  };
  appendEntry?(customType: string, data: unknown): void;
  sendMessage(message: {
    customType: "postbox-reply";
    content: string;
    display: true;
    details: { sessionId: string | null; id: string; seq: number; seqs?: readonly number[] };
  }, options: { triggerTurn: true; deliverAs: "steer" } | { triggerTurn: false }): void;
}

export interface RegisterPostboxOptions {
  readonly client?: PostboxClient;
  readonly heartbeatIntervalMs?: number;
  readonly onWake?: (event: WakeableEvent, cursor: string | null) => void;
  readonly onReply?: (
    event: WakeableEvent,
    sub: Omit<ReplySubscriptionHandle, "unsubscribe"> | null,
  ) => void;
  readonly onError?: (error: unknown) => void;
  /** Clock in ms for forum windows and peer release time (tests). Default Date.now. */
  readonly now?: () => number;
  /**
   * Identity of this process and a look at the process table (tests). They decide if a session
   * takes its last address again. Default: /proc on Linux, ps on macOS.
   */
  readonly processes?: {
    self(): { machine: string; boot: string; space: string; pid: number; start: string };
    probe(pid: number): { phase: "Gone" | "Unknown" } | { phase: "Running"; start: string };
  };
  /**
   * Reads this session's terminal tab name (tests). Resolves to the name, null for none,
   * or undefined when it cannot tell (the last name stays). Default: the Rex tab label.
   */
  readonly readTabLabel?: () => Promise<string | null | undefined>;
  /**
   * Markdown host for message bodies and markdown attachments. The Pi entry
   * (pi_extension.mjs) passes Pi's own Markdown component; without one, a plain renderer draws them.
   */
  readonly markdown?: { readonly kind: string; lines(text: string, width: number, opts?: { noColor?: boolean; color?: (text: string) => string }): string[] } | null;
}

export default function registerPostboxExtension(
  pi: PiExtensionApi,
  options?: RegisterPostboxOptions,
): {
  client: PostboxClient;
  subscribeReply: (opts: {
    readonly target: SubscriptionTarget | Record<string, unknown>;
    readonly since?: number | null;
    readonly once?: boolean;
  }) => ReplySubscriptionHandle;
  syncSessionDisplayName: (
    ctx?: { cwd?: string; sessionManager?: { getSessionName?: () => string | null | undefined } },
    opts?: { sendHeartbeat?: boolean },
  ) => boolean;
  syncSessionModel: (
    ctxOrModel?: unknown,
    opts?: { sendHeartbeat?: boolean },
  ) => boolean;
  getWatcher: () => PostboxWatcher | null;
};
