import type { PostboxClient, SubscriptionTarget } from "./client.d.ts";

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
  readonly exposure?: "direct" | "codemode" | "deferred" | "hidden";
  readonly defaultActive?: boolean;
  execute(id: string, params: unknown, signal?: AbortSignal, onUpdate?: unknown, ctx?: unknown): Promise<ToolResult>;
}

export interface CreatePostboxToolsOptions {
  /** Watches what a tool starts: the answer to a form, a comment on a page, a post on a new thread. */
  readonly subscribeReply?: (opts: {
    readonly target: SubscriptionTarget | Record<string, unknown>;
    readonly since?: number | null;
    readonly once?: boolean;
  }) => unknown;
  /** Does this session receive messages? A one-shot run does not. Default: yes. */
  readonly listening?: () => boolean;
  /** The channel of the project in a folder. */
  readonly channelOf?: (cwd: string) => Promise<string | null>;
  readonly attachmentsDir?: string;
  readonly directory?: unknown;
  readonly mailbox?: Mailbox;
}

export interface MessageResult {
  readonly text: string;
  readonly details: Record<string, unknown>;
}

/** The work of the `message` tool. Other extensions reach it through the event `message:route`. */
export interface Mailbox {
  send(input: { readonly to: string | readonly string[]; readonly text: string }, context?: { readonly extra?: readonly string[] }): Promise<MessageResult>;
  note(event: Record<string, unknown>): void;
  restore(events: readonly Record<string, unknown>[]): void;
}

export type ToolName = "message" | "postbox_read" | "publish";

/** The tools of earlier versions, and what to use now. */
export const RETIRED_TOOLS: Readonly<Record<string, string>>;

export function validateToolParams(toolName: ToolName, params: unknown): Record<string, unknown>;
export function createMessageTool(mailbox: Mailbox, options?: { readonly directory?: unknown; readonly name?: string }): PiToolDefinition;
export function createRetiredTools(mailbox: Mailbox, options?: { readonly directory?: unknown }): PiToolDefinition[];
export function createPostboxTools(
  client: PostboxClient,
  options?: CreatePostboxToolsOptions,
): PiToolDefinition[];
