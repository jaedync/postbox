import type { PostboxClient, ReplySubscriptionHandle, SubscriptionTarget } from "./client.d.ts";

export class ToolValidationError extends Error {
  readonly toolName: string;
  readonly code: "validation_error";
  constructor(toolName: string, message: string);
}

export interface ToolTextContent {
  readonly type: "text";
  readonly text: string;
}

export interface ToolResult {
  readonly isError?: true;
  readonly content: ToolTextContent[];
  readonly details: unknown;
}

export interface PiToolDefinition {
  readonly name: string;
  readonly label: string;
  readonly description: string;
  readonly parameters: Record<string, unknown>;
  execute(id: string, params: unknown, signal?: AbortSignal, onUpdate?: unknown, ctx?: unknown): Promise<ToolResult>;
}

export interface CreatePostboxToolsOptions {
  readonly subscribeReply?: (opts: {
    readonly target: SubscriptionTarget | Record<string, unknown>;
    readonly since?: number | null;
    readonly once?: boolean;
  }) => ReplySubscriptionHandle;
}

export function validateToolParams(toolName: string, rawParams: unknown, defaultPrincipal?: string): Record<string, unknown>;
export function createPostboxTools(
  client: PostboxClient,
  options?: CreatePostboxToolsOptions,
): PiToolDefinition[];
