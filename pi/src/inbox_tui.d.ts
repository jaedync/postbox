import type { PostboxClient, ThreadSummary } from "./client.d.ts";

export type Bucket = "inbox" | "working" | "snoozed" | "settled";

export const BUCKETS: readonly Bucket[];

export interface SnoozePreset {
  readonly label: string;
  readonly seconds: number;
}

export const SNOOZE_PRESETS: readonly SnoozePreset[];

export type InboxViewState =
  | { readonly view: "BucketList" }
  | { readonly view: "ThreadDetail"; readonly threadId: string; readonly scrollOffset: number }
  | { readonly view: "ComposeReply"; readonly threadId: string; readonly draft: string }
  | { readonly view: "SnoozePicker"; readonly threadId: string; readonly selectedPresetIndex: number };

export interface InboxTuiState {
  readonly viewState: InboxViewState;
  readonly activeBucket: Bucket;
  readonly selectedIndex: number;
  readonly threads: readonly ThreadSummary[];
  readonly statusMessage: string | null;
}

export type InboxTuiAction =
  | { readonly type: "Key"; readonly key: string }
  | { readonly type: "ThreadsLoaded"; readonly threads: readonly ThreadSummary[] }
  | { readonly type: "ActionCompleted"; readonly message: string }
  | { readonly type: "ActionFailed"; readonly error: string };

export type InboxTuiEffect =
  | { readonly type: "Close" }
  | { readonly type: "ClaimThread"; readonly threadId: string }
  | { readonly type: "SettleThread"; readonly threadId: string }
  | { readonly type: "SnoozeThread"; readonly threadId: string; readonly durationSeconds: number }
  | { readonly type: "SubmitReply"; readonly threadId: string; readonly body: string };

export function bucketForPhase(phase: string | null | undefined): Bucket;
export function threadsInBucket(threads: readonly ThreadSummary[], bucket: Bucket): ThreadSummary[];
export function createInboxTuiState(threads?: readonly ThreadSummary[]): InboxTuiState;
export function reduceInboxTui(
  state: InboxTuiState,
  action: InboxTuiAction,
): { state: InboxTuiState; effects: InboxTuiEffect[] };
export function renderInboxTui(state: InboxTuiState, width: number, height: number): string[];
export function normalizeTerminalKey(data: string): string;
export function openInboxOverlay(
  ui: { custom?: Function; notify?: (message: string, level?: string) => void } | undefined,
  client: PostboxClient,
  options?: { height?: number },
): Promise<InboxTuiState>;
