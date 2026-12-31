import type { EventEmitter } from "node:events";
import type { BackoffConfig, ConnectionState, DeliveryEvent, WakeableEvent } from "./connection.d.ts";

export interface PeerInfo {
  readonly address?: string;
  readonly forum_listening?: boolean;
  readonly id: string;
  readonly name: string;
  readonly machine: string;
  readonly status: string;
  readonly cwd: string;
  readonly last_seen_at: number;
}

export interface PeerMessage {
  readonly id: string;
  readonly from: string;
  readonly to: string;
  readonly text: string;
  readonly thread_id: string | null;
  readonly ask_id: string | null;
  readonly at: number;
}

/** A window asks the hub for the address of its session. */
export interface SessionClaim {
  readonly session: string;
  /** Absent for a name that the user chose. */
  readonly window?: string;
  /** The address that this window has now. */
  readonly current?: string;
  /** Addresses from the session file, the latest first. */
  readonly last: readonly string[];
}

export interface RpcOkResponse {
  /** From a hub that gives addresses to sessions: which events are for this session, and in which database. */
  readonly hold?: { readonly since: number; readonly journal: string; readonly idle?: readonly string[] };
  readonly status: "ok";
  readonly event_seq?: number;
  readonly message_id?: string;
  readonly reply?: string;
  readonly peers?: PeerInfo[];
  readonly messages?: PeerMessage[];
  /** When no session is registered with the name that a message went to. */
  readonly note?: string;
}

export type ThreadTarget = "any" | { readonly agent: string };
export type SubMode = "wake" | "digest" | "silent";

export type ThreadState =
  | { readonly phase: "inbox" }
  | { readonly phase: "working"; readonly owner: string; readonly lease_until: number }
  | { readonly phase: "waiting_agent"; readonly target: ThreadTarget }
  | { readonly phase: "snoozed"; readonly wake_at: number }
  | { readonly phase: "settled" };

export interface ThreadRecord {
  readonly state: ThreadState;
  readonly approval: { readonly pending: boolean; readonly approved_by: string | null };
  readonly hop_count: number;
  readonly subscriptions: Record<string, SubMode>;
  readonly wakes_sent: Record<string, number>;
  readonly digests_sent: Record<string, number>;
  readonly clock: number;
}

export interface ThreadSummary {
  readonly id: string;
  readonly slug: string;
  readonly title: string;
  readonly record: ThreadRecord;
  readonly created_at: number;
  readonly updated_at: number;
}

export interface TransitionOutcome {
  readonly next: ThreadRecord;
  readonly deliveries: DeliveryEvent[];
}

export interface StoredMessage {
  readonly id: string;
  readonly event_seq?: number;
  readonly notify_peer?: string;
  readonly delivery_id?: string;
  readonly thread_id: string;
  readonly via: string;
  readonly author: string;
  readonly kind: string;
  readonly body: string;
  readonly created_at: number;
}

/** The answer to a post. An agent that names others in `wake` gets both lists. */
export interface PostedMessage extends StoredMessage {
  readonly notified?: readonly { readonly notify_peer: string; readonly delivery_id: string }[];
  readonly not_woken?: readonly {
    readonly name: string;
    readonly reason: "unknown" | "ambiguous" | "away" | "yourself" | "limit";
  }[];
}

export type ArtifactKind =
  | "markdown"
  | "html"
  | "form"
  | "diff"
  | "gallery"
  | "dashboard"
  | "motion"
  | "card";

export interface PublishArtifactOptions {
  readonly title: string;
  readonly kind?: ArtifactKind;
  readonly body?: string;
  readonly payload?: Record<string, unknown>;
  readonly threadId?: string;
  readonly slug?: string;
  readonly artifactId?: string;
  readonly createThread?: boolean;
  readonly initialPhase?: "inbox" | "waiting_agent";
  readonly private?: boolean;
  readonly allowInfra?: boolean;
  readonly customInfraPatterns?: readonly string[];
}

export interface ArtifactRecord {
  readonly id: string;
  readonly slug: string;
  readonly title: string;
  readonly kind: ArtifactKind;
  readonly private: boolean;
  readonly current_rev: number;
  readonly server_rev: number;
  readonly thread_id: string | null;
  readonly author: string;
  readonly via: string;
  readonly created_at: number;
  readonly updated_at: number;
}

export interface ArtifactRevision {
  readonly artifact_id: string;
  readonly rev: number;
  readonly title: string;
  readonly body_text: string;
  readonly payload: unknown;
  readonly rendered_html: string | null;
  readonly content_hash: string;
  readonly author: string;
  readonly via: string;
  readonly created_at: number;
}

export interface PublishArtifactResult {
  readonly artifact: ArtifactRecord;
  readonly revision: ArtifactRevision;
  readonly warnings: readonly unknown[];
  readonly event_seq?: number;
}

export interface SearchHit {
  readonly thread_id: string;
  readonly title: string;
  readonly snippet: string;
}

export type ApiCommandBody =
  | { readonly action: "set_subscription"; readonly agent: string; readonly mode: SubMode }
  | { readonly action: "claim" }
  | { readonly action: "renew" }
  | { readonly action: "handoff"; readonly next_target: ThreadTarget }
  | { readonly action: "ask_human" }
  | { readonly action: "settle" }
  | { readonly action: "ack" }
  | { readonly action: "approve" }
  | { readonly action: "snooze"; readonly wake_at: number };

export class PostboxRpcError extends Error {
  readonly code: string;
  readonly cycle: string[] | null;
  constructor(code: string, message: string, cycle?: string[] | null);
}

export function serversMatch(a: unknown, b: unknown): boolean;
export function isRemoteBaseUrl(baseUrl: string): boolean;

export class PostboxHttpError extends Error {
  readonly status: number;
  readonly body: string;
  constructor(status: number, body: string);
}

export interface SavedCredentials {
  readonly server: string | null;
  readonly token: string | null;
  readonly scope: string | null;
  readonly path: string;
}

export interface ResolvedClientConfig {
  readonly baseUrl: string;
  readonly token: string | null;
  readonly socketPath: string | null;
  readonly principal: string;
  readonly peer: string;
  readonly explicitPeer: boolean;
  readonly displayName: string | null;
  readonly model: string | null;
  readonly harness: string | null;
  readonly transport: ClientTransportMode;
  readonly credentialsPath: string | null;
}

export function sanitizeDisplayName(raw: unknown): string | null;
export function sanitizeModelName(raw: unknown): string | null;
export function sanitizeHarnessName(raw: unknown): string | null;
export function extractModelName(source: unknown): string | null;
export function deriveSessionDisplayName(opts?: {
  sessionName?: string | null;
  rexLabel?: string | null;
  cwd?: string | null;
  env?: NodeJS.ProcessEnv;
  homedir?: string;
}): string | null;
export function deriveSessionPeerAddress(opts?: {
  env?: NodeJS.ProcessEnv;
  cwd?: string;
  hostname?: string;
  prefix?: string;
  randomHex?: string;
}): string;

export function defaultSocketPath(opts?: { env?: NodeJS.ProcessEnv; homedir?: string }): string;
export function credentialSearchPaths(opts?: { env?: NodeJS.ProcessEnv; homedir?: string }): string[];
export function loadSavedCredentials(opts?: {
  env?: NodeJS.ProcessEnv;
  homedir?: string;
  credentialsPath?: string | null;
  onWarning?: (msg: string) => void;
}): SavedCredentials | null;
export function resolveClientConfig(
  options?: PostboxClientOptions,
  runtime?: { env?: NodeJS.ProcessEnv; homedir?: string; onWarning?: (msg: string) => void },
): ResolvedClientConfig;
export function encodeTarget(target: string | { agent: string } | null | undefined): ThreadTarget;

export type SubscriptionTarget =
  | { readonly kind: "thread"; readonly thread_id: string; readonly posts_only?: true }
  | { readonly kind: "human_thread"; readonly thread_id: string; readonly words_only?: true }
  | { readonly kind: "artifact"; readonly artifact_id: string; readonly artifact_rev?: number; readonly thread_id?: string }
  | { readonly kind: "ask"; readonly ask_id: string }
  | { readonly kind: "peer"; readonly peer: string; readonly wake_agent?: string; readonly forum_listening?: true }
  | { readonly kind: "all" };

export type ReplySubscriptionState =
  | { readonly phase: "Active"; readonly lastSeq: number | null }
  | { readonly phase: "Delivered"; readonly seq: number }
  | { readonly phase: "Cancelled" };

export interface ReplySubscriptionHandle {
  readonly id: string;
  readonly target: SubscriptionTarget;
  readonly since: number | null;
  readonly once: boolean;
  readonly state: ReplySubscriptionState;
  unsubscribe(): boolean;
}

export interface WaitForReplyOptions {
  readonly threadId?: string;
  readonly artifactId?: string;
  readonly askId?: string;
  readonly peer?: string;
  readonly since?: number | null;
  /** Overall deadline in milliseconds. Omit to keep waiting. */
  readonly timeoutMs?: number;
  readonly signal?: AbortSignal;
}

export type WaitForReplyResult =
  | {
      readonly matched: true;
      readonly failed?: boolean;
      readonly event: WakeableEvent;
      readonly missed?: number;
      readonly cursor_reset?: boolean;
    }
  | {
      readonly matched: false;
      readonly timeout: true;
      readonly last_seq: number;
      readonly missed?: number;
      readonly cursor_reset?: boolean;
    };

export function normalizeSubscriptionTarget(raw: Record<string, unknown> | null | undefined): SubscriptionTarget;
export function transitionReplySubscription(
  state: ReplySubscriptionState,
  event:
    | { readonly type: "MATCH"; readonly seq: number }
    | { readonly type: "CURSOR_RESET"; readonly headSeq: number }
    | { readonly type: "CANCEL" },
  once?: boolean,
): { state: ReplySubscriptionState; emit: boolean };
export function matchesSubscriptionTarget(
  target: SubscriptionTarget,
  ev: Record<string, unknown> | null | undefined,
): boolean;

export interface PostboxWatcherOptions {
  readonly baseUrl: string;
  readonly token?: string | null;
  readonly selfPrincipal?: string | null;
  readonly backoff?: Partial<BackoffConfig>;
  readonly initialCursor?: string | null;
  /** The header that proves the address of a window. A refused stream emits `address_lost`. */
  readonly hold?: Record<string, string>;
  readonly filter?: Record<string, unknown> | null;
  readonly since?: number | null;
  /** Reconnect when the SSE stream is silent this long (default 45000 ms; server keepalive is 15 s). */
  readonly idleTimeoutMs?: number;
}

export declare class PostboxWatcher extends EventEmitter {
  constructor(options: PostboxWatcherOptions);
  readonly state: ConnectionState;
  /** Last SSE event cursor seen, or null. */
  readonly cursor: string | null;
  /** Safe cursor to persist on shutdown without advancing past a non-live replay. */
  safeCursor(subId?: string | null): string | null;
  /** Latest known journal baseline for waits without an explicit since. */
  readonly subscriptionCursor: number | null;
  /** Journal head seq from the 408 cursor_reset answer of /api/wait, or null. */
  fetchHeadSeq(): Promise<number | null>;
  setSelfPrincipal(identities: string | readonly string[] | Set<string>): void;
  start(): void;
  stop(): void;
  subscribe(opts: {
    readonly target: SubscriptionTarget | Record<string, unknown>;
    readonly since?: number | null;
    readonly once?: boolean;
  }): ReplySubscriptionHandle;
  unsubscribe(id: string): boolean;
  listSubscriptions(): readonly Omit<ReplySubscriptionHandle, "unsubscribe">[];
  on(event: "state", listener: (state: ConnectionState) => void): this;
  on(event: "event", listener: (payload: WakeableEvent, id: string | null) => void): this;
  on(event: "wake", listener: (payload: WakeableEvent, cursor: string | null) => void): this;
  on(
    event: "reply",
    listener: (payload: WakeableEvent, sub: Omit<ReplySubscriptionHandle, "unsubscribe">) => void,
  ): this;
  on(event: "cursor_reset", listener: (headSeq: number) => void): this;
  on(event: "replay_error", listener: (error: Error, subscriptionId: string) => void): this;
  on(event: "ask_failed", listener: (payload: WakeableEvent) => void): this;
  on(event: "suppressed", listener: (reason: string) => void): this;
  on(event: string | symbol, listener: (...args: unknown[]) => void): this;
}

export type ClientTransportMode = "auto" | "unix" | "http";

export interface PostboxClientOptions {
  readonly socketPath?: string | null;
  readonly baseUrl?: string;
  readonly token?: string | null;
  readonly principal?: string;
  readonly peer?: string;
  readonly displayName?: string | null;
  readonly model?: unknown;
  readonly harness?: string | null;
  readonly sessionName?: string | null;
  readonly cwd?: string;
  readonly transport?: ClientTransportMode;
  readonly requestTimeoutMs?: number;
  readonly backoff?: Partial<BackoffConfig>;
  readonly credentialsPath?: string | null;
  readonly env?: NodeJS.ProcessEnv;
  readonly homedir?: string;
  readonly onWarning?: (msg: string) => void;
}

export interface PostboxIdentity {
  readonly principal_id: string;
  readonly peer?: string;
  readonly handle?: string;
  readonly via?: string;
  readonly scope?: string;
}

export declare class PostboxClient extends EventEmitter {
  readonly socketPath: string | null;
  readonly baseUrl: string;
  readonly token: string | null;
  principal: string;
  canonicalPrincipal: string | null;
  peer: string;
  readonly hasExplicitPeer: boolean;
  displayName: string | null;
  model: string | null;
  harness: string | null;
  readonly transport: ClientTransportMode;
  readonly credentialsPath: string | null;
  readonly requestTimeoutMs: number;
  readonly backoff: Partial<BackoffConfig>;

  constructor(options?: PostboxClientOptions);
  setPeer(peerAddress: string): boolean;
  setDisplayName(nextName: string | null | undefined): boolean;
  setModel(nextModel: unknown): boolean;
  setHarness(nextHarness: string | null | undefined): boolean;
  usesHttpTransport(): boolean;
  usesHttpPresence(): boolean;
  close(): void;
  unixRpc(req: Record<string, unknown>, timeoutMs?: number): Promise<RpcOkResponse>;
  rpcHttp(req: Record<string, unknown>, timeoutMs?: number): Promise<RpcOkResponse>;
  rpc(req: Record<string, unknown>, opts?: { timeoutMs?: number; fallbackToHttp?: boolean }): Promise<RpcOkResponse>;
  ping(): Promise<RpcOkResponse>;
  register(info: { id: string; name: string; machine: string; cwd: string; displayName?: string | null; model?: unknown; harness?: string | null; forum_listening?: boolean; session?: SessionClaim }): Promise<RpcOkResponse>;
  registerPeer(info: Parameters<PostboxClient["register"]>[0]): Promise<RpcOkResponse>;
  heartbeat(params?: { peer?: string; name?: string; machine?: string; displayName?: string | null; model?: unknown; harness?: string | null; forum_listening?: boolean }): Promise<{ status: string; peer: string; last_seen_at: number; model?: string; harness?: string }>;
  heartbeatPeer(params?: Parameters<PostboxClient["heartbeat"]>[0]): ReturnType<PostboxClient["heartbeat"]>;
  disconnect(params?: { peer?: string; name?: string; machine?: string }): Promise<{ status: string; peer: string; failed_asks: number; at: number }>;
  whoami(): Promise<PostboxIdentity>;
  listPeers(): Promise<PeerInfo[]>;
  send(params: { from?: string; to: string; text: string; threadId?: string }): Promise<RpcOkResponse>;
  pollInbox(peer?: string): Promise<PeerMessage[]>;
  /** `correlationId` and `wait: false` need HTTP. On the local socket they are an error. */
  ask(params: { from?: string; to: string; text: string; timeoutMs?: number; correlationId?: string; wait?: boolean }): Promise<RpcOkResponse>;
  reply(params: { askId: string; from?: string; text: string }): Promise<RpcOkResponse>;
  healthz(): Promise<{ status: string; service: string }>;
  listThreads(opts?: { phase?: string }): Promise<ThreadSummary[]>;
  getThread(threadId: string): Promise<ThreadSummary>;
  listMessages(threadId: string): Promise<Record<string, unknown>[]>;
  listThreadArtifacts(threadId: string, opts?: { limit?: number }): Promise<Record<string, unknown>[]>;
  getArtifact(artifactId: string, opts?: { rev?: number }): Promise<Record<string, unknown>>;
  getArtifactAnswers(artifactId: string): Promise<Record<string, unknown>>;
  fetchHubBytes(routePath: string, opts?: { maxBytes?: number; timeoutMs?: number }): Promise<{ contentType: string; bytes: Buffer }>;
  startThreadIn(channel: string, thread: { slug: string; title: string; inbox?: boolean; key?: string }): Promise<ThreadSummary>;
  createThread(body: {
    slug: string;
    title: string;
    subscribers?: [string, SubMode][];
    target?: string | { agent: string };
  }): Promise<ThreadSummary>;
  sendCommand(threadId: string, commandBody: ApiCommandBody): Promise<TransitionOutcome>;
  renewThread(threadId: string): Promise<TransitionOutcome>;
  claimThread(threadId: string): Promise<TransitionOutcome>;
  pickupNotifications(threadId: string, deliveryIds: readonly string[], batchId: string, recoverFor?: string): Promise<{ readonly accepted: readonly string[] }>;
  ackDelivery(threadId: string, stage: "picked_up" | "delivered", artifactId?: string | null, serverRev?: number): Promise<unknown>;
  /** `as` names the worker of this session that wrote the post. A second try with the same `key` makes no second post. */
  postMessage(threadId: string, message: { kind: string; body: string; notify_peer?: string; wake?: string[]; as?: string; key?: string }): Promise<PostedMessage>;
  publishArtifact(input: PublishArtifactOptions): Promise<PublishArtifactResult>;
  /** Publish files or folders from disk with their original bytes. */
  publishPaths(input: {
    readonly paths: readonly string[];
    readonly cwd?: string;
    readonly kind?: string;
    readonly title?: string;
    readonly fields?: Record<string, unknown>;
    readonly check?: boolean;
  }): Promise<{ readonly result: PublishArtifactResult; readonly warnings: readonly string[] }>;
  search(query: string, opts?: { limit?: number }): Promise<SearchHit[]>;
  waitForReply(opts?: WaitForReplyOptions): Promise<WaitForReplyResult>;
  createWatcher(opts?: {
    selfPrincipal?: string | null;
    initialCursor?: string | null;
    backoff?: Partial<BackoffConfig>;
    filter?: Record<string, unknown> | null;
    since?: number | null;
    idleTimeoutMs?: number;
  }): PostboxWatcher;
  httpJson<T = unknown>(method: string, routePath: string, body?: unknown, opts?: { timeoutMs?: number; expectedStatus?: number }): Promise<T>;
}
