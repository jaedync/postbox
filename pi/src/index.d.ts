import type { PostboxClient, PostboxWatcher, ReplySubscriptionHandle, SubscriptionTarget } from "./client.d.ts";
import type { WakeableEvent } from "./connection.d.ts";
import type { PiToolDefinition } from "./tools.d.ts";

export * from "./connection.d.ts";
export * from "./client.d.ts";
export * from "./inbox_tui.d.ts";
export * from "./tools.d.ts";

export function formatReplySummary(ev: Record<string, unknown>): string;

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
  sendUserMessage?(content: string, options?: { deliverAs?: "followUp" | "steer" }): void;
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
