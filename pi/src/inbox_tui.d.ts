import type { PostboxClient, ThreadSummary } from "./client.d.ts";

export type Bucket = "inbox" | "working" | "snoozed" | "settled";

export const BUCKETS: readonly Bucket[];

export interface SnoozePreset {
  readonly label: string;
  readonly seconds: number;
}

export const SNOOZE_PRESETS: readonly SnoozePreset[];

/** Where ComposeReply and SnoozePicker go back to. */
export type ReturnView = "BucketList" | "ThreadDetail";

export type InboxViewState =
  | { readonly view: "BucketList" }
  | { readonly view: "ThreadDetail"; readonly threadId: string; readonly scrollOffset: number }
  | { readonly view: "AttachmentNumber"; readonly threadId: string; readonly scrollOffset: number; readonly digits: string; readonly choices: readonly InboxAttachment[] }
  | { readonly view: "ComposeReply"; readonly threadId: string; readonly draft: string; readonly returnTo: ReturnView }
  | { readonly view: "SnoozePicker"; readonly threadId: string; readonly selectedPresetIndex: number; readonly returnTo: ReturnView }
  | { readonly view: "AttachmentDetail"; readonly threadId: string; readonly artifactId: string; readonly scrollOffset: number };

/** A message as `GET /api/threads/:id/messages` returns it. */
export interface InboxMessage {
  readonly id: string;
  readonly via?: string;
  readonly author?: string;
  readonly author_handle?: string;
  readonly kind?: string;
  readonly body?: string;
  readonly created_at?: number;
}

/** An attachment row: an artifact linked to the thread. */
export interface InboxAttachment {
  readonly id: string;
  readonly title: string;
  readonly kind: string;
  readonly rev: number | null;
  readonly size?: number;
  readonly fields?: number;
  readonly items?: ReadonlyArray<{ id: string; title: string; src: string; width?: number; height?: number }>;
  /** Why the size and items could not be read, when the detail fetch failed. */
  readonly detailError?: string;
}

export type ThreadLoad =
  | { readonly phase: "Loading"; readonly token: number; readonly previous: ThreadLoaded | null; readonly at?: number; readonly open?: true }
  | { readonly phase: "LoadingAgain"; readonly token: number; readonly previous: ThreadLoaded | null; readonly at?: number; readonly open?: true }
  | ThreadLoaded
  | { readonly phase: "Failed"; readonly error: string; readonly previous: ThreadLoaded | null };

export interface ThreadLoaded {
  readonly phase: "Loaded";
  readonly messages: readonly InboxMessage[];
  readonly attachments: readonly InboxAttachment[];
  readonly warning: string | null;
}

/** What the attachment view shows: `readArtifact` without image bytes. */
export interface AttachmentRead {
  readonly summary: InboxAttachment;
  readonly savedPath: string;
  readonly text: string;
  readonly answers: unknown;
  readonly images: ReadonlyArray<{ item: number; title: string; src: string; path: string; mimeType: string }>;
  readonly answersError?: string | null;
  readonly skipped: ReadonlyArray<{ item: number; title: string; src: string; reason: string }>;
}

export type ArtifactLoad =
  | { readonly phase: "Loading"; readonly token: number }
  | { readonly phase: "Loaded"; readonly read: AttachmentRead }
  | { readonly phase: "Failed"; readonly error: string };

export interface InboxTuiState {
  readonly viewState: InboxViewState;
  readonly activeBucket: Bucket;
  readonly selectedIndex: number;
  readonly threads: readonly ThreadSummary[];
  readonly statusMessage: string | null;
  readonly threadData: Readonly<Record<string, ThreadLoad>>;
  readonly artifactData: Readonly<Record<string, ArtifactLoad>>;
  /** threadId -> updated_at when this session last opened it. */
  readonly seen: Readonly<Record<string, number>>;
  /** Threads that sent this session an event. */
  readonly news: readonly string[];
  /** threadId -> the seen value before the current visit; newer messages are new. */
  readonly since: Readonly<Record<string, number | null>>;
  /** threadId -> Unix seconds of its first event since it was last opened. */
  readonly newsAt: Readonly<Record<string, number>>;
  /** Counter for load tokens. */
  readonly loads: number;
  readonly list: ListLoad;
  readonly jump: JumpState;
}

export type ListLoad =
  | { readonly phase: "Idle" }
  | { readonly phase: "Loading"; readonly token: number; readonly message: string | null }
  | { readonly phase: "LoadingAgain"; readonly token: number; readonly message: string | null };

export type JumpState = { readonly phase: "None" } | { readonly phase: "Pending"; readonly threadId: string };

export const NEWS_SLACK_SECONDS: 60;

export type InboxTuiAction =
  | { readonly type: "Key"; readonly key: string }
  | { readonly type: "ThreadsLoaded"; readonly threads: readonly ThreadSummary[]; readonly token?: number }
  | { readonly type: "ThreadsLoadFailed"; readonly token: number; readonly error: string }
  | { readonly type: "RefreshList"; readonly message?: string }
  | { readonly type: "ThreadLoaded"; readonly threadId: string; readonly token: number; readonly messages: readonly InboxMessage[]; readonly attachments: readonly InboxAttachment[]; readonly warning?: string | null }
  | { readonly type: "ThreadLoadFailed"; readonly threadId: string; readonly token: number; readonly error: string }
  | { readonly type: "ArtifactLoaded"; readonly artifactId: string; readonly token: number; readonly read: AttachmentRead }
  | { readonly type: "ArtifactLoadFailed"; readonly artifactId: string; readonly token: number; readonly error: string }
  | { readonly type: "ScrollTo"; readonly offset: number; readonly jumped?: boolean }
  | { readonly type: "Paste"; readonly text: string }
  | { readonly type: "News"; readonly threadId: string; readonly at?: number }
  | { readonly type: "ReloadThread"; readonly threadId: string }
  | { readonly type: "ActionCompleted"; readonly message: string }
  | { readonly type: "ActionFailed"; readonly error: string };

export type InboxTuiEffect =
  | { readonly type: "Close" }
  | { readonly type: "ClaimThread"; readonly threadId: string }
  | { readonly type: "SettleThread"; readonly threadId: string }
  | { readonly type: "SnoozeThread"; readonly threadId: string; readonly durationSeconds: number }
  | { readonly type: "SubmitReply"; readonly threadId: string; readonly body: string }
  | { readonly type: "LoadThreads"; readonly token: number }
  | { readonly type: "LoadThread"; readonly threadId: string; readonly token: number; readonly open?: true }
  | { readonly type: "LoadArtifact"; readonly artifactId: string; readonly token: number }
  | { readonly type: "MarkSeen"; readonly threadId: string; readonly updatedAt: number };


export interface InboxFeed {
  readonly seen: Map<string, number>;
  readonly news: Set<string>;
  readonly newsAt: Map<string, number>;
  notify(threadId: string, seq?: number, at?: number): void;
  markSeen(threadId: string, updatedAt: number): void;
  onEvent(listener: (threadId: string) => void): () => void;
}

export function createInboxFeed(opts?: { limit?: number; onError?: (err: Error) => void; now?: () => number }): InboxFeed;
export function isNewThread(state: InboxTuiState, thread: ThreadSummary): boolean;
export function threadAttachments(state: InboxTuiState, threadId: string): readonly InboxAttachment[];
export function ageText(seconds: number, nowMs: number): string;

export interface InboxRenderOptions {
  paint?: unknown;
  now?: number;
  timeZone?: string;
  lookup?: { webUrl?: (routePath: string) => string | null };
}

export function scrollInfo(
  state: InboxTuiState,
  width: number,
  height: number,
  opts?: InboxRenderOptions,
): { max: number; firstNew: number | null; bodyHeight: number } | null;
export function frameLines(inner: readonly string[], width: number, paint: unknown, title?: string): string[];

export function bucketForPhase(phase: string | null | undefined): Bucket;
export function threadsInBucket(threads: readonly ThreadSummary[], bucket: Bucket): ThreadSummary[];
export function createInboxTuiState(
  threads?: readonly ThreadSummary[],
  opts?: { seen?: Record<string, number>; news?: readonly string[]; newsAt?: Record<string, number> },
): InboxTuiState;
export function reduceInboxTui(
  state: InboxTuiState,
  action: InboxTuiAction,
): { state: InboxTuiState; effects: InboxTuiEffect[] };
export function renderInboxTui(state: InboxTuiState, width: number, height: number, opts?: InboxRenderOptions): string[];
export function normalizeTerminalKey(data: string): string;
export function pasteText(data: string): string | null;
export function eventSeconds(ev: unknown): number | undefined;
export const MAX_MESSAGE_CHARS: 16000;
export function openInboxOverlay(
  ui: { custom?: Function; notify?: (message: string, level?: string) => void } | undefined,
  client: PostboxClient,
  options?: {
    height?: number;
    directory?: unknown;
    feed?: InboxFeed;
    seen?: Map<string, number>;
    news?: Set<string>;
    attachmentsDir?: string;
    onEvent?: (listener: (threadId: string) => void) => () => void;
  },
): Promise<InboxTuiState>;
