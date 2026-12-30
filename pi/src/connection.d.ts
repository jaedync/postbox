export type TransportKind = "unix" | "http";

export interface BackoffConfig {
  readonly baseDelayMs: number;
  readonly maxDelayMs: number;
}

export const DEFAULT_BACKOFF: BackoffConfig;

export type ConnectionState =
  | { readonly kind: "Disconnected"; readonly cursor: string | null }
  | { readonly kind: "Connecting"; readonly transport: TransportKind; readonly attempt: number; readonly cursor: string | null }
  | { readonly kind: "Live"; readonly transport: TransportKind; readonly cursor: string | null }
  | {
      readonly kind: "Backoff";
      readonly transport: TransportKind;
      readonly attempt: number;
      readonly nextRetryAt: number;
      readonly lastError: string;
      readonly cursor: string | null;
    };

export interface DeliveryEvent {
  readonly agent: string;
  readonly kind: "wake" | "digest";
}

export interface WakeableEvent {
  readonly kind?: string;
  readonly actor?: string;
  readonly from?: string;
  readonly to?: string;
  readonly thread_id?: string | null;
  readonly notify_peer?: string;
  /** All agents that the post went to. Each of them has its own delivery. */
  readonly notified?: readonly string[];
  readonly message_id?: string;
  readonly delivery_id?: string;
  readonly rerouted?: boolean;
  readonly phase?: string | null;
  readonly deliveries?: readonly DeliveryEvent[];
  readonly at?: number;
  readonly [key: string]: unknown;
}

export type ConnectionEvent =
  | { readonly type: "CONNECT"; readonly transport: TransportKind; readonly now?: number }
  | { readonly type: "CONNECTED"; readonly transport?: TransportKind; readonly cursor?: string | null }
  | { readonly type: "EVENT_RECEIVED"; readonly eventId?: string | null; readonly event: WakeableEvent }
  | { readonly type: "ERROR"; readonly error: string; readonly now?: number }
  | { readonly type: "RETRY_TIMER"; readonly now?: number; readonly transport?: TransportKind }
  | { readonly type: "DISCONNECT" };

export type ConnectionEffect =
  | { readonly type: "OpenTransport"; readonly transport: TransportKind; readonly cursor: string | null }
  | { readonly type: "ScheduleRetry"; readonly at: number; readonly attempt: number }
  | { readonly type: "DeliverWake"; readonly event: WakeableEvent; readonly cursor: string | null }
  | { readonly type: "SuppressSelfWake"; readonly reason: string }
  | { readonly type: "CloseTransport" }
  | { readonly type: "Ignored"; readonly reason: string };

export interface TransitionConfig {
  readonly selfPrincipal?: string | null;
  readonly backoff?: Partial<BackoffConfig>;
}

export function createConnectionState(cursor?: string | null): ConnectionState;
export function computeBackoffDelay(attempt: number, backoff?: Partial<BackoffConfig>): number;
export function filterWakeEvent(
  event: WakeableEvent | null | undefined,
  selfPrincipal: string | null | undefined,
): { deliver: boolean; reason: string };
export function transition(
  state: ConnectionState,
  event: ConnectionEvent,
  config?: TransitionConfig,
): { state: ConnectionState; effects: ConnectionEffect[] };
