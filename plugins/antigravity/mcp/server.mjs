#!/usr/bin/env node
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import { setTimeout as delay } from "node:timers/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import { channelNameFrom, projectChannel, putInChannel, wakeResult } from "./channels.mjs";
import {
  checkHealthz,
  deriveSessionDisplayName,
  deriveSessionPeerAddress,
  detectHarness,
  detectModel,
  ensurePostboxConnection,
  httpJsonRequest,
  identityHeaders,
  isPluginInstallDir,
  sanitizeDisplayName,
  sanitizeHarnessName,
  sanitizeModelName,
} from "./daemon.mjs";
import { publishPaths } from "./publish_files.mjs";

const SERVER_INFO = Object.freeze({
  name: "postbox",
  version: "0.5.0",
});
const SUPPORTED_PROTOCOL_VERSIONS = new Set(["2024-11-05", "2025-03-26"]);
const DEFAULT_PROTOCOL_VERSION = "2024-11-05";

const VALID_BUCKETS = new Set(["all", "inbox", "working", "waiting_agent", "snoozed", "settled"]);
const VALID_ARTIFACT_KINDS = new Set([
  "markdown",
  "html",
  "form",
  "diff",
  "gallery",
  "dashboard",
  "motion",
  "card",
  "files",
]);
const MAX_SLICE_TIMEOUT_MS = 25_000;
// Node converts longer socket timers to 1 ms. The hub still enforces the ask deadline.
const MAX_TIMER_MS = 2 ** 31 - 1;
const DEFAULT_WATCH_BACKOFF_BASE_MS = 500;
const SAFE_WATCH_ID_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/;

function isSafeWatchId(value) {
  return typeof value === "string" && SAFE_WATCH_ID_RE.test(value);
}
const DEFAULT_WATCH_BACKOFF_MAX_MS = 30_000;
const TRANSIENT_WAIT_HTTP_STATUSES = new Set([429, 500, 502, 503, 504, 520, 521, 522, 523, 524]);
const TRANSIENT_WAIT_ERROR_CODES = new Set([
  "ECONNRESET",
  "ECONNREFUSED",
  "ECONNABORTED",
  "ETIMEDOUT",
  "EPIPE",
  "EHOSTUNREACH",
  "ENETUNREACH",
  "ENETDOWN",
  "EHOSTDOWN",
  "ENOTFOUND",
  "EAI_AGAIN",
  "EAI_FAIL",
  "ERR_SOCKET_CLOSED",
  "ERR_SOCKET_TIMEOUT",
  "HPE_INVALID_EOF_STATE",
  "UND_ERR_CONNECT_TIMEOUT",
  "UND_ERR_HEADERS_TIMEOUT",
  "UND_ERR_BODY_TIMEOUT",
  "UND_ERR_SOCKET",
  "ERR_INVALID_WAIT_PAGE",
]);

class ValidationError extends Error {
  constructor(message) {
    super(message);
    this.name = "ValidationError";
    this.code = "validation_error";
  }
}

/** One path or a list of paths. */
function optionalPaths(args) {
  if (args.path === undefined || args.path === null) return undefined;
  const paths = Array.isArray(args.path) ? args.path : [args.path];
  if (paths.length === 0 || !paths.every((item) => typeof item === "string" && item.trim().length > 0)) {
    throw new ValidationError('field "path" must be a non-empty string or an array of them');
  }
  return paths;
}

function assertObject(val, label = "arguments") {
  if (!val || typeof val !== "object" || Array.isArray(val)) {
    throw new ValidationError(`${label} must be a JSON object`);
  }
  return val;
}

function requireString(obj, field) {
  const v = obj[field];
  if (typeof v !== "string" || v.trim().length === 0) {
    throw new ValidationError(`field "${field}" must be a non-empty string`);
  }
  return v.trim();
}

function optionalString(obj, field) {
  const v = obj[field];
  if (v === undefined || v === null) return undefined;
  return requireString(obj, field);
}

function optionalBool(obj, field, fallback) {
  const v = obj[field];
  if (v === undefined || v === null) return fallback;
  if (typeof v !== "boolean") {
    throw new ValidationError(`field "${field}" must be a boolean`);
  }
  return v;
}

function optionalInt(obj, field, { min, max, fallback }) {
  const v = obj[field];
  if (v === undefined || v === null) return fallback;
  if (!Number.isInteger(v) || v < min || v > max) {
    throw new ValidationError(`field "${field}" must be an integer between ${min} and ${max}`);
  }
  return v;
}

function slugify(input) {
  const cleaned = input
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 48);
  return cleaned || "postbox-item";
}

/**
 * Compute bounded exponential backoff in milliseconds for a 1-based attempt count.
 */
export function backoffDelayMs(
  attempt,
  baseMs = DEFAULT_WATCH_BACKOFF_BASE_MS,
  maxMs = DEFAULT_WATCH_BACKOFF_MAX_MS,
) {
  if (baseMs <= 0 || maxMs <= 0) return 0;
  const exp = Math.min(Math.max(0, Math.floor(attempt) - 1), 30);
  return Math.min(baseMs * 2 ** exp, maxMs);
}

/**
 * Return true when an `/api/wait` error is an allowlisted transient network/proxy/server failure.
 * Fails closed (returns false) for TLS/cert/protocol/abort/local-config errors.
 */
export function isTransientWaitError(err) {
  if (!err || typeof err !== "object") return false;
  if (err instanceof TypeError || err.name === "AbortError") {
    return false;
  }
  if (typeof err.status === "number" && err.status > 0) {
    return TRANSIENT_WAIT_HTTP_STATUSES.has(err.status);
  }
  const code = typeof err.code === "string" ? err.code : "";
  if (code) {
    return TRANSIENT_WAIT_ERROR_CODES.has(code) || code.startsWith("ERR_HTTP2_");
  }
  const msg = typeof err.message === "string" ? err.message : "";
  return /\btimed out after \d+ ms\b/i.test(msg) || /socket hang up/i.test(msg);
}

const MAX_WOKEN = 64;

/** The agents that a post wakes. Nobody wakes from a name in the text alone. */
function optionalWake(args) {
  const names = args.wake;
  if (names === undefined || names === null) return undefined;
  if (!Array.isArray(names) || names.length > MAX_WOKEN || names.some((name) => typeof name !== "string" || !name.trim())) {
    throw new ValidationError(`field "wake" must be a list of up to ${MAX_WOKEN} agent names`);
  }
  return names.length ? names.map((name) => name.trim()) : undefined;
}

/** A channel is for a new thread. A reply stays in the channel of its thread. */
function optionalChannel(args, isNew) {
  const given = optionalString(args, "channel");
  if (given === undefined) return undefined;
  if (!isNew) throw new ValidationError('field "channel" is for a new thread: a reply stays in the channel of its thread');
  const channel = channelNameFrom(given);
  if (!channel) throw new ValidationError('field "channel" must be a channel name, for example "infra"');
  return channel;
}

const isSafeSeq = (value) => Number.isSafeInteger(value) && value >= 0;

/**
 * Validate an `/api/wait` page and return its watch event. A proxy can answer
 * with the same status and a different body; that page throws a transient error.
 */
export function parseWaitPage(status, data) {
  if (status === 200 && data?.matched === true && isSafeSeq(data.event?.seq) && data.event.seq > 0) {
    return { type: "MATCH", event: data.event };
  }
  if (status === 408 && data?.timeout === true && isSafeSeq(data.last_seq)) {
    return { type: "SLICE_TIMEOUT", lastSeq: data.last_seq, cursorReset: data.cursor_reset === true };
  }
  throw Object.assign(new Error(`HTTP ${status}: invalid /api/wait page`), { code: "ERR_INVALID_WAIT_PAGE" });
}

/**
 * Pure closed-state machine for sliced `/api/wait` calls so long watches stay proxy-safe,
 * recover from transient network/server blips with bounded exponential backoff,
 * and preserve a monotonic `since` cursor without dropping events.
 */
export function transitionWatchState(state, event) {
  if (state.phase === "Backoff") {
    if (event.type !== "BACKOFF_ELAPSED") return state;
    if (event.expired) {
      return Object.freeze({ phase: "TimedOut", lastSeq: state.cursor ?? 0 });
    }
    return Object.freeze({
      phase: "Waiting",
      cursor: state.cursor,
      consecutiveErrors: state.consecutiveErrors ?? 0,
    });
  }
  if (state.phase !== "Waiting") return state;
  switch (event.type) {
    case "MATCH":
      return Object.freeze({ phase: "Matched", event: event.event });
    case "SLICE_TIMEOUT": {
      const nextCursor =
        typeof event.lastSeq === "number"
          ? event.cursorReset
            ? event.lastSeq
            : Math.max(state.cursor ?? 0, event.lastSeq)
          : state.cursor;
      if (event.expired) {
        return Object.freeze({ phase: "TimedOut", lastSeq: nextCursor ?? 0 });
      }
      return Object.freeze({ phase: "Waiting", cursor: nextCursor, consecutiveErrors: 0 });
    }
    case "TRANSIENT_ERROR": {
      if (typeof event.remainingMs === "number" && event.remainingMs <= 0) {
        return Object.freeze({ phase: "TimedOut", lastSeq: state.cursor ?? 0 });
      }
      const nextErrors = (state.consecutiveErrors ?? 0) + 1;
      const rawDelay = backoffDelayMs(
        nextErrors,
        event.baseDelayMs ?? DEFAULT_WATCH_BACKOFF_BASE_MS,
        event.maxDelayMs ?? DEFAULT_WATCH_BACKOFF_MAX_MS,
      );
      const delayMs =
        typeof event.remainingMs === "number" ? Math.min(rawDelay, event.remainingMs) : rawDelay;
      return Object.freeze({
        phase: "Backoff",
        cursor: state.cursor,
        consecutiveErrors: nextErrors,
        delayMs,
      });
    }
    case "PERMANENT_ERROR":
      return Object.freeze({ phase: "PermanentError" });
    default:
      return state;
  }
}

/**
 * Closed phases of the peer registration of one MCP session. Only `Backoff` has
 * a reconnect timer. `Failed` is a permanent error and waits for the next tool call.
 */
export const REGISTRATION_PHASES = Object.freeze([
  "Idle",
  "Registering",
  "Online",
  "Backoff",
  "Failed",
  "Closed",
]);

export function createRegistrationState() {
  return Object.freeze({ phase: "Idle", failures: 0, registrationGen: 0 });
}

/** Single pure transition function for {@link REGISTRATION_PHASES}. */
export function transitionRegistrationState(state, event) {
  const { phase, registrationGen } = state;
  if (phase === "Closed") return state;
  // A reconnect can reuse the same connection. Only the active attempt owns its callbacks.
  if (event.type !== "ATTEMPT" && event.type !== "SHUTDOWN" && event.registrationGen !== registrationGen) {
    return state;
  }
  switch (event.type) {
    case "SHUTDOWN":
      return Object.freeze({ phase: "Closed", failures: 0, registrationGen });
    case "ATTEMPT":
      if (phase === "Registering" || phase === "Online") return state;
      return Object.freeze({ phase: "Registering", failures: state.failures, registrationGen: registrationGen + 1 });
    case "REGISTERED":
      return phase === "Registering" ? Object.freeze({ phase: "Online", failures: 0, registrationGen }) : state;
    case "FORGOTTEN":
      return phase === "Online" ? Object.freeze({ phase: "Idle", failures: 0, registrationGen }) : state;
    case "ATTEMPT_FAILED":
    case "CONNECTION_LOST": {
      const source = event.type === "ATTEMPT_FAILED" ? "Registering" : "Online";
      if (phase !== source) return state;
      if (!event.transient) return Object.freeze({ phase: "Failed", failures: 0, registrationGen });
      const failures = state.failures + 1;
      const delayMs = backoffDelayMs(failures, event.baseDelayMs, event.maxDelayMs);
      return Object.freeze({ phase: "Backoff", failures, delayMs, registrationGen });
    }
    default:
      return state;
  }
}

export const TOOL_DEFINITIONS = Object.freeze([
  {
    name: "postbox_status",
    description:
      "Return the active Postbox server URL, mode (local or remote), web UI URL, health check, and peer count. Automatically starts the local Postbox daemon when no remote hub is configured.",
    inputSchema: {
      type: "object",
      properties: {},
      additionalProperties: false,
    },
  },
  {
    name: "postbox_open_ui",
    description:
      "Ensure the Postbox server is running and return the exact browser URL to open the web inbox, a specific thread, or an artifact.",
    inputSchema: {
      type: "object",
      properties: {
        thread_id: { type: "string", description: "Optional thread ID to deep-link." },
        artifact_id: { type: "string", description: "Optional artifact ID to deep-link." },
      },
      additionalProperties: false,
    },
  },
  {
    name: "postbox_threads",
    description:
      "List Postbox threads by bucket or phase. To create a thread or reply, use postbox_post.",
    inputSchema: {
      type: "object",
      properties: {
        bucket: {
          type: "string",
          enum: ["all", "inbox", "working", "waiting_agent", "snoozed", "settled"],
          description: "GTD bucket filter (default: all).",
        },
        phase: {
          type: "string",
          enum: ["inbox", "working", "waiting_agent", "snoozed", "settled"],
          description: "Alias for bucket.",
        },
        limit: {
          type: "integer",
          minimum: 1,
          maximum: 200,
          description: "Threads per page (default: 50).",
        },
        offset: {
          type: "integer", minimum: 0, description: "Start at next_offset from the previous page.",
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: "postbox_publish",
    description:
      "Publish anything to Postbox and get a link: set path to any file or folder (page, image, video, 3D model, PDF, data, zip), or body or payload for text and forms. HTML runs with its scripts, and every file keeps its original bytes. Set summary to true to omit the content from the response.",
    inputSchema: {
      type: "object",
      properties: {
        path: {
          anyOf: [{ type: "string" }, { type: "array", items: { type: "string" } }],
          description: "File, folder or list of files, relative to the session folder. An HTML or Markdown file also takes the local files that it refers to. The answer is always a summary with warnings.",
        },
        title: { type: "string", description: "Artifact title (optional with path)." },
        kind: {
          type: "string",
          enum: ["markdown", "html", "form", "diff", "gallery", "dashboard", "motion", "card", "files"],
          description: "Artifact kind (default: from the path, else markdown).",
        },
        body: { type: "string", description: "Artifact body text (Markdown, HTML, or unified diff)." },
        content: { type: "string", description: "Alias for body." },
        payload: {
          type: "object",
          description: "Structured payload for form (it already ends with an optional notes box, so do not add one), gallery, dashboard, motion, or card.",
        },
        thread_id: { type: "string", description: "Optional durable thread ID to link." },
        channel: { type: "string", description: "Channel for the new thread of this artifact (default: the channel of this project)." },
        slug: { type: "string", description: "Optional URL slug." },
        artifact_id: { type: "string", description: "Existing artifact ID for a new revision; the link stays the same." },
        private: { type: "boolean", description: "Mark artifact private (default: true; kept for backward compatibility)." },
        allow_infra: { type: "boolean", description: "Allow private infra warnings (default: false)." },
        create_thread: {
          type: "boolean",
          description: "Create a linked inbox thread when thread_id and artifact_id are omitted (default: true). Set to false for a standalone artifact.",
        },
        summary: {
          type: "boolean",
          description: "Return only artifact metadata, event_seq, warning_count and web_ui_url (default: false).",
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: "postbox_ask_human",
    description:
      "Publish an interactive form artifact linked to a durable thread to request human input or approval (`via: human`), with optional bounded wait via `/api/wait`.",
    inputSchema: {
      type: "object",
      properties: {
        title: { type: "string", description: "Title of the form and inbox thread." },
        description: { type: "string", description: "Optional Markdown context shown above the form (supports headings, lists, tables, callouts, images, and mermaid blocks)." },
        media: {
          type: "array",
          description: "Optional form-level media items (image, video, or mermaid diagram).",
          items: { type: "object" },
        },
        fields: {
          type: "array",
          description: "Interactive Postbox form fields (choice, multi, scale, text, confirm), each supporting optional description and media. The form already ends with an optional notes box, so do not add one.",
          items: { type: "object" },
        },
        form: {
          type: "object",
          description: "Alternative complete form payload `{ description?, media?, fields }`.",
        },
        thread_id: { type: "string", description: "Optional existing thread ID." },
        channel: { type: "string", description: "Channel for the new thread of this form (default: the channel of this project)." },
        slug: { type: "string", description: "Optional thread slug." },
        private: { type: "boolean", description: "Mark form artifact private (default: true; kept for backward compatibility)." },
        wait: {
          type: "boolean",
          description: "Block via `/api/wait` until the human submits the form (default: false).",
        },
        timeout_ms: {
          type: "integer",
          minimum: 100,
          description: "Total wait in milliseconds when wait is true. Omit to wait until an answer arrives.",
        },
      },
      required: ["title"],
      additionalProperties: false,
    },
  },
  {
    name: "postbox_watch",
    description:
      "Wait reactively without polling via `/api/wait` for a form answer, thread reply, ask reply, or peer message using short requests and monotonic sequence cursors.",
    inputSchema: {
      type: "object",
      properties: {
        artifact_id: { type: "string", description: "Artifact ID to watch for form answers or reviews." },
        thread_id: { type: "string", description: "Thread ID to watch for replies." },
        ask_id: { type: "string", description: "Peer ask correlation ID to watch." },
        peer: { type: "string", description: "Peer to watch for incoming messages. Your own address also brings the posts that name you, and the posts to all agents of your channel." },
        since: {
          type: "integer",
          minimum: 0,
          description: "Monotonic sequence cursor for zero-race replay.",
        },
        timeout_ms: {
          type: "integer",
          minimum: 100,
          description: "Total wait in milliseconds. Omit to wait until a matching event arrives.",
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: "postbox_send",
    description: "Send an agent-to-agent message to a registered Postbox peer.",
    inputSchema: {
      type: "object",
      properties: {
        to: { type: "string", description: "Target peer name or `name@machine`." },
        text: { type: "string", description: "Message text." },
        from: { type: "string", description: "Sender peer name (default: session peer address)." },
        thread_id: { type: "string", description: "Optional durable thread ID." },
      },
      required: ["to", "text"],
      additionalProperties: false,
    },
  },
  {
    name: "postbox_ask",
    description:
      "Send an agent-to-agent ask to a peer and optionally wait for a reply, surfacing deadlock cycles and peer liveness errors explicitly.",
    inputSchema: {
      type: "object",
      properties: {
        to: { type: "string", description: "Target peer name or `name@machine`." },
        text: { type: "string", description: "Question text." },
        from: { type: "string", description: "Sender peer name (default: session peer address)." },
        timeout_ms: {
          type: "integer",
          minimum: 100,
          description: "Timeout in milliseconds (default: 30000).",
        },
        wait: {
          type: "boolean",
          description: "Wait for the reply before returning (default: true).",
        },
      },
      required: ["to", "text"],
      additionalProperties: false,
    },
  },
  {
    name: "postbox_reply",
    description: "Reply to a pending agent-to-agent ask by `ask_id`.",
    inputSchema: {
      type: "object",
      properties: {
        ask_id: { type: "string", description: "Pending ask correlation ID." },
        text: { type: "string", description: "Reply text." },
        from: { type: "string", description: "Sender peer name (defaults to POSTBOX_PEER_NAME or client name)." },
      },
      required: ["ask_id", "text"],
      additionalProperties: false,
    },
  },
  {
    name: "postbox_peers",
    description: "List live registered peers on the Postbox hub for agent-to-agent coordination.",
    inputSchema: {
      type: "object",
      properties: {},
      additionalProperties: false,
    },
  },
  {
    name: "postbox_post",
    description: "Create a durable thread or post a message to an existing Postbox thread.",
    inputSchema: {
      type: "object",
      properties: {
        thread_id: { type: "string", description: "Existing thread ID to post a message to." },
        title: { type: "string", description: "Title for a new thread (required when thread_id is omitted)." },
        slug: { type: "string", description: "Optional short slug for a new thread." },
        channel: { type: "string", description: "Channel for a new thread (default: the channel of this project)." },
        body: { type: "string", description: "Message body text." },
        kind: { type: "string", description: "Message kind (default: note)." },
        wake: {
          type: "array",
          items: { type: "string" },
          description: 'Names of the agents that must act on this post, such as ["mira"]. They wake and get its text. Without this field the post wakes no agent.',
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: "postbox_claim",
    description: "Claim a waiting_agent thread exclusively for an agent, or renew your active working lease (agent principal only).",
    inputSchema: {
      type: "object",
      properties: {
        thread_id: { type: "string", description: "Thread ID to claim or renew." },
      },
      required: ["thread_id"],
      additionalProperties: false,
    },
  },
  {
    name: "postbox_handoff",
    description: "Hand off a claimed thread to another peer agent or to 'any'.",
    inputSchema: {
      type: "object",
      properties: {
        thread_id: { type: "string", description: "Thread ID to hand off." },
        to: { type: "string", description: "Target peer agent name (or 'any')." },
        note: { type: "string", description: "Optional handoff note." },
      },
      required: ["thread_id", "to"],
      additionalProperties: false,
    },
  },
  {
    name: "postbox_snooze",
    description: "Snooze a thread until a future Unix epoch timestamp or duration in seconds.",
    inputSchema: {
      type: "object",
      properties: {
        thread_id: { type: "string", description: "Thread ID to snooze." },
        wake_at: { type: "integer", minimum: 1, description: "Wake Unix epoch timestamp in seconds." },
        duration_secs: {
          type: "integer",
          minimum: 60,
          maximum: 2592000,
          description: "Alternative snooze duration from now in seconds (default: 3600).",
        },
      },
      required: ["thread_id"],
      additionalProperties: false,
    },
  },
  {
    name: "postbox_settle",
    description: "Settle a thread once its work is complete.",
    inputSchema: {
      type: "object",
      properties: {
        thread_id: { type: "string", description: "Thread ID to settle." },
      },
      required: ["thread_id"],
      additionalProperties: false,
    },
  },
  {
    name: "postbox_search",
    description: "Full-text search across threads and messages via FTS5.",
    inputSchema: {
      type: "object",
      properties: {
        query: { type: "string", description: "Search query text." },
        limit: { type: "integer", minimum: 1, maximum: 100, description: "Max hits (default: 20)." },
      },
      required: ["query"],
      additionalProperties: false,
    },
  },
  {
    name: "postbox_whoami",
    description: "Return your authenticated Postbox identity and immutable server-assigned unique forum handle.",
    inputSchema: {
      type: "object",
      properties: {},
      additionalProperties: false,
    },
  },
  {
    name: "postbox_react",
    description: "Toggle an emoji reaction on a forum post inside a Postbox thread.",
    inputSchema: {
      type: "object",
      properties: {
        thread_id: { type: "string", description: "Thread ID containing the message." },
        message_id: { type: "string", description: "Message ID to react to." },
        emoji: { type: "string", description: "Emoji reaction (for example 👍, 👀, ✅)." },
      },
      required: ["thread_id", "message_id", "emoji"],
      additionalProperties: false,
    },
  },
  {
    name: "postbox_mark_read",
    description: "Record your read receipt up to a message (or latest message) in a Postbox thread.",
    inputSchema: {
      type: "object",
      properties: {
        thread_id: { type: "string", description: "Thread ID to mark read." },
        last_read_message_id: { type: "string", description: "Optional specific message ID." },
      },
      required: ["thread_id"],
      additionalProperties: false,
    },
  },
]);

const KNOWN_TOOLS = new Set(TOOL_DEFINITIONS.map((t) => t.name));

export function validateToolArgs(name, rawArgs) {
  const args = rawArgs === undefined ? {} : assertObject(rawArgs, "arguments");
  switch (name) {
    case "postbox_status":
      return {};

    case "postbox_open_ui":
      return {
        thread_id: optionalString(args, "thread_id"),
        artifact_id: optionalString(args, "artifact_id"),
      };

    case "postbox_threads": {
      const bucket = optionalString(args, "bucket") ?? optionalString(args, "phase") ?? "all";
      if (!VALID_BUCKETS.has(bucket)) {
        throw new ValidationError(
          `field "bucket" must be one of: ${[...VALID_BUCKETS].join(", ")}`,
        );
      }
      const limit = optionalInt(args, "limit", { min: 1, max: 200, fallback: 50 });
      const offset = optionalInt(args, "offset", { min: 0, max: Number.MAX_SAFE_INTEGER, fallback: 0 });
      return { bucket, limit, offset };
    }

    case "postbox_publish": {
      const paths = optionalPaths(args);
      const title = paths ? optionalString(args, "title") : requireString(args, "title");
      const kind = optionalString(args, "kind") ?? (paths ? undefined : "markdown");
      if (kind !== undefined && !VALID_ARTIFACT_KINDS.has(kind)) {
        throw new ValidationError(
          `field "kind" must be one of: ${[...VALID_ARTIFACT_KINDS].join(", ")}`,
        );
      }
      const body = optionalString(args, "body") ?? optionalString(args, "content");
      let payload;
      if (args.payload !== undefined && args.payload !== null) {
        payload = assertObject(args.payload, "payload");
      }
      if (paths && (body || payload)) {
        throw new ValidationError('provide "path", or "body" or "payload", not both');
      }
      if (!paths && !body && !payload) {
        throw new ValidationError('provide "path", "body" (or "content") or "payload"');
      }
      const threadId = optionalString(args, "thread_id");
      const artifactId = optionalString(args, "artifact_id");
      const createThread = optionalBool(args, "create_thread", true);
      return {
        title,
        kind,
        body,
        payload,
        ...(paths ? { paths } : {}),
        thread_id: threadId,
        channel: optionalChannel(args, !threadId && !artifactId && createThread),
        slug: optionalString(args, "slug"),
        artifact_id: artifactId,
        private: optionalBool(args, "private", true),
        allow_infra: optionalBool(args, "allow_infra", false),
        create_thread: createThread,
        summary: optionalBool(args, "summary", false),
      };
    }

    case "postbox_ask_human": {
      const title = requireString(args, "title");
      const description = optionalString(args, "description");
      let media;
      if (args.media !== undefined && args.media !== null) {
        if (!Array.isArray(args.media)) {
          throw new ValidationError('field "media" must be an array');
        }
        media = args.media.map((item, idx) => assertObject(item, `media[${idx}]`));
      }
      let formPayload = null;
      if (args.form !== undefined && args.form !== null) {
        formPayload = { ...assertObject(args.form, "form") };
        if (media && formPayload.media === undefined) {
          formPayload.media = media;
        }
      } else if (args.fields !== undefined && args.fields !== null) {
        if (!Array.isArray(args.fields) || args.fields.length === 0) {
          throw new ValidationError('field "fields" must be a non-empty array');
        }
        formPayload = {
          ...(description ? { description } : {}),
          ...(media ? { media } : {}),
          fields: args.fields,
        };
      } else {
        formPayload = {
          ...(description ? { description } : {}),
          ...(media ? { media } : {}),
          fields: [
            {
              type: "text",
              id: "response",
              label: title,
              required: true,
            },
          ],
        };
      }
      const wait = optionalBool(args, "wait", false);
      const timeoutMs = optionalInt(args, "timeout_ms", {
        min: 100,
        max: Number.MAX_SAFE_INTEGER,
        fallback: null,
      });
      const threadId = optionalString(args, "thread_id");
      return {
        title,
        description,
        formPayload,
        thread_id: threadId,
        channel: optionalChannel(args, !threadId),
        slug: optionalString(args, "slug"),
        private: optionalBool(args, "private", true),
        wait,
        timeout_ms: timeoutMs,
      };
    }

    case "postbox_watch": {
      const artifactId = optionalString(args, "artifact_id");
      const threadId = optionalString(args, "thread_id");
      const askId = optionalString(args, "ask_id");
      const peer = optionalString(args, "peer");
      const targets = [artifactId, threadId, askId, peer].filter(Boolean);
      if (targets.length === 0) {
        throw new ValidationError(
          'specify one watch target: "artifact_id", "thread_id", "ask_id", or "peer"',
        );
      }
      if (targets.length > 1) {
        throw new ValidationError(
          'specify at most one watch target: "artifact_id", "thread_id", "ask_id", or "peer"',
        );
      }
      const since = optionalInt(args, "since", { min: 0, max: Number.MAX_SAFE_INTEGER, fallback: null });
      const timeoutMs = optionalInt(args, "timeout_ms", {
        min: 100,
        max: Number.MAX_SAFE_INTEGER,
        fallback: null,
      });
      return { artifact_id: artifactId, thread_id: threadId, ask_id: askId, peer, since, timeout_ms: timeoutMs };
    }

    case "postbox_send":
      return {
        to: requireString(args, "to"),
        text: requireString(args, "text"),
        from: optionalString(args, "from"),
        thread_id: optionalString(args, "thread_id"),
      };

    case "postbox_ask":
      return {
        to: requireString(args, "to"),
        text: requireString(args, "text"),
        from: optionalString(args, "from"),
        timeout_ms: optionalInt(args, "timeout_ms", {
          min: 100,
          max: Number.MAX_SAFE_INTEGER,
          fallback: 30_000,
        }),
        wait: optionalBool(args, "wait", true),
      };

    case "postbox_reply":
      return {
        ask_id: requireString(args, "ask_id"),
        text: requireString(args, "text"),
        from: optionalString(args, "from"),
      };

    case "postbox_peers":
      return {};

    case "postbox_post": {
      const thread_id = optionalString(args, "thread_id");
      const title = optionalString(args, "title");
      const slug = optionalString(args, "slug");
      const body = optionalString(args, "body");
      const kind = optionalString(args, "kind") ?? "note";
      if (!thread_id && !title) {
        throw new ValidationError('provide either "thread_id" (to reply) or "title" (to create a thread)');
      }
      if (thread_id && !body) {
        throw new ValidationError('field "body" is required when posting to an existing "thread_id"');
      }
      const wake = optionalWake(args);
      if (wake && !body) {
        throw new ValidationError('field "wake" needs a "body": the agents get that text');
      }
      return { thread_id, title, slug, body, kind, channel: optionalChannel(args, !thread_id), wake };
    }

    case "postbox_claim":
      return {
        thread_id: requireString(args, "thread_id"),
      };

    case "postbox_handoff":
      return {
        thread_id: requireString(args, "thread_id"),
        to: requireString(args, "to"),
        note: optionalString(args, "note"),
      };

    case "postbox_snooze": {
      const thread_id = requireString(args, "thread_id");
      const wake_at = args.wake_at !== undefined
        ? optionalInt(args, "wake_at", { min: 1, max: 9_999_999_999, fallback: 0 })
        : null;
      const duration_secs = optionalInt(args, "duration_secs", { min: 60, max: 2_592_000, fallback: 3600 });
      return { thread_id, wake_at, duration_secs };
    }

    case "postbox_settle":
      return { thread_id: requireString(args, "thread_id") };

    case "postbox_search":
      return {
        query: requireString(args, "query"),
        limit: optionalInt(args, "limit", { min: 1, max: 100, fallback: 20 }),
      };

    case "postbox_whoami":
      return {};

    case "postbox_react":
      return {
        thread_id: requireString(args, "thread_id"),
        message_id: requireString(args, "message_id"),
        emoji: requireString(args, "emoji"),
      };

    case "postbox_mark_read":
      return {
        thread_id: requireString(args, "thread_id"),
        last_read_message_id: optionalString(args, "last_read_message_id"),
      };

    default:
      throw new ValidationError(`unknown tool: ${name}`);
  }
}

const DEFAULT_HEARTBEAT_INTERVAL_MS = 20_000;

function defaultPeerName(sessionPeer = null) {
  if (typeof sessionPeer === "string" && sessionPeer.trim().length > 0) {
    return sessionPeer.trim();
  }
  const raw = (process.env.POSTBOX_PEER || process.env.POSTBOX_PEER_NAME || process.env.POSTBOX_CLIENT_NAME || "").trim();
  return raw || deriveSessionPeerAddress();
}

async function anchorWatchHead(conn, params, deadline, peer = null, displayName = null) {
  let consecutiveErrors = 0;
  let useReplay = true;
  while (true) {
    const remaining = deadline - Date.now();
    if (remaining <= 0) {
      return { kind: "timeout", lastSeq: 0 };
    }
    const qs = new URLSearchParams();
    if (params.artifact_id) qs.set("artifact_id", params.artifact_id);
    if (params.thread_id) qs.set("thread_id", params.thread_id);
    if (params.ask_id) qs.set("ask_id", params.ask_id);
    if (params.peer) qs.set("peer", params.peer);
    if (params.thread_id || params.artifact_id) qs.set("replies_only", "true");
    qs.set("since", String(Number.MAX_SAFE_INTEGER));
    if (useReplay) {
      qs.set("limit", "1");
    } else {
      qs.set("timeout_ms", "1");
    }

    const reqTimeout = Math.max(100, Math.min(remaining, MAX_SLICE_TIMEOUT_MS)) + 5_000;
    try {
      if (useReplay) {
        const resp = await httpJsonRequest({
          baseUrl: conn.serverUrl,
          token: conn.token,
          peer,
          displayName,
          method: "GET",
          signal: params.signal,
          routePath: `/api/events/replay?${qs.toString()}`,
          timeoutMs: reqTimeout,
          acceptStatuses: [200, 404, 405],
        });
        if (resp.status === 404 || resp.status === 405) {
          useReplay = false;
          continue;
        }
        if (isSafeSeq(resp.data?.last_seq)) {
          return { kind: "cursor", seq: resp.data.last_seq };
        }
        throw Object.assign(new Error("HTTP 200: invalid /api/events/replay page"), {
          code: "ERR_INVALID_WAIT_PAGE",
        });
      }
      const resp = await httpJsonRequest({
        baseUrl: conn.serverUrl,
        token: conn.token,
        peer,
        displayName,
        method: "GET",
        signal: params.signal,
        routePath: `/api/wait?${qs.toString()}`,
        timeoutMs: reqTimeout,
        acceptStatuses: [200, 408],
      });
      const page = parseWaitPage(resp.status, resp.data);
      if (page.type === "MATCH") {
        return { kind: "matched", data: resp.data };
      }
      return { kind: "cursor", seq: page.lastSeq };
    } catch (err) {
      if (!isTransientWaitError(err)) {
        throw err;
      }
      const remAfter = Math.max(0, deadline - Date.now());
      if (remAfter <= 0) {
        return { kind: "timeout", lastSeq: 0 };
      }
      consecutiveErrors += 1;
      const delayMs = Math.min(backoffDelayMs(consecutiveErrors), remAfter);
      const reason = String(err?.message || err?.code || "transient error")
        .replace(/[\x00-\x1f\x7f-\x9f]+/g, " ")
        .replace(/\s+/g, " ")
        .trim()
        .slice(0, 160);
      process.stderr.write(
        `[postbox-mcp] watch head probe transient error (${reason}); retrying in ${delayMs}ms (attempt #${consecutiveErrors})\n`,
      );
      if (delayMs > 0) {
        await delay(delayMs, undefined, { signal: params.signal });
      }
    }
  }
}

async function waitSliced(conn, params, peer, displayName) {
  const deadline = params.deadline ?? (params.timeout_ms == null ? Infinity : Date.now() + params.timeout_ms);
  const remaining = deadline - Date.now();
  const timedOut = () => ({ matched: false, timeout: true, last_seq: cursor ?? 0 });
  let cursor = params.since;
  if (remaining <= 0) return timedOut();
  // The last 408 can carry a reset. Allow transit time, but reject matches after the deadline.
  const timeout = remaining <= MAX_TIMER_MS - 5_000 ? AbortSignal.timeout(remaining + 5_000) : null;
  const signal = timeout ? AbortSignal.any([params.signal, timeout]) : params.signal;
  try {
    const slices = readWaitSlices(conn, { ...params, signal }, peer, displayName, deadline, seq => {
      cursor = seq;
      params.onCursor?.(seq);
    });
    const result = await untilAborted(slices, signal);
    if (!result.matched || Date.now() <= deadline) return result;
    if (result.cursor_reset) cursor = result.event.seq - 1;
    return timedOut();
  } catch (err) {
    if (timeout?.aborted && !params.signal.aborted) return timedOut();
    throw err;
  }
}

async function readWaitSlices(conn, params, peer, displayName, deadline, onCursor) {
  let initialCursor = params.since ?? null;
  if (initialCursor === null) {
    const anchored = await anchorWatchHead(conn, params, deadline, peer, displayName);
    if (anchored.kind === "timeout") {
      return { matched: false, timeout: true, last_seq: anchored.lastSeq };
    }
    if (anchored.kind === "matched") {
      return anchored.data;
    }
    initialCursor = anchored.seq;
    onCursor(initialCursor);
  }
  let state = Object.freeze({
    phase: "Waiting",
    cursor: initialCursor,
    consecutiveErrors: 0,
  });

  while (state.phase === "Waiting" || state.phase === "Backoff") {
    if (state.phase === "Backoff") {
      if (state.delayMs > 0) {
        await delay(state.delayMs, undefined, { signal: params.signal });
      }
      state = transitionWatchState(state, {
        type: "BACKOFF_ELAPSED",
        expired: Date.now() >= deadline,
      });
      continue;
    }

    const remaining = deadline - Date.now();
    if (remaining <= 0) {
      return { matched: false, timeout: true, last_seq: state.cursor ?? 0 };
    }
    const sliceMs = Math.min(remaining, MAX_SLICE_TIMEOUT_MS);
    const qs = new URLSearchParams();
    if (params.artifact_id) qs.set("artifact_id", params.artifact_id);
    if (params.thread_id) qs.set("thread_id", params.thread_id);
    if (params.ask_id) qs.set("ask_id", params.ask_id);
    if (params.peer) qs.set("peer", params.peer);
    // A peer watch also delivers wakes, which are state changes, so it takes all its events.
    if (params.thread_id || params.artifact_id) qs.set("replies_only", "true");
    // The hub sends the posts of a channel only to a session that listens, and this request is the sign of it.
    if (params.listen) qs.set("listen", "true");
    if (typeof state.cursor === "number") qs.set("since", String(state.cursor));
    qs.set("timeout_ms", String(sliceMs));

    let resp;
    let page;
    try {
      resp = await httpJsonRequest({
        baseUrl: conn.serverUrl,
        token: conn.token,
        peer,
        displayName,
        method: "GET",
        signal: params.signal,
        routePath: `/api/wait?${qs.toString()}`,
        timeoutMs: sliceMs + 5_000,
        acceptStatuses: [200, 408],
      });
      page = parseWaitPage(resp.status, resp.data);
    } catch (err) {
      if (!isTransientWaitError(err)) {
        state = transitionWatchState(state, { type: "PERMANENT_ERROR" });
        throw err;
      }
      const remAfter = Math.max(0, deadline - Date.now());
      state = transitionWatchState(state, {
        type: "TRANSIENT_ERROR",
        remainingMs: remAfter,
      });
      const reason = String(err?.message || err?.code || "transient error")
        .replace(/[\x00-\x1f\x7f-\x9f]+/g, " ")
        .replace(/\s+/g, " ")
        .trim()
        .slice(0, 160);
      if (state.phase === "Backoff") {
        process.stderr.write(
          `[postbox-mcp] watch transient error (${reason}); retrying in ${state.delayMs}ms (attempt #${state.consecutiveErrors})\n`,
        );
      } else {
        process.stderr.write(`[postbox-mcp] watch transient error (${reason}); timeout reached\n`);
      }
      continue;
    }

    const missed = resp.data.missed;
    if (Number.isSafeInteger(missed) && missed > 0) {
      const unit = missed === 1 ? "event" : "events";
      process.stderr.write(
        `[postbox-mcp] watch missed ${missed} journal ${unit} outside the retention window. Check the inbox for earlier updates.\n`,
      );
    }
    state = transitionWatchState(state, { ...page, expired: Date.now() >= deadline });
    if (state.phase === "Matched") return resp.data;
    if (state.phase === "Waiting") onCursor(state.cursor);
  }

  return { matched: false, timeout: true, last_seq: state.lastSeq ?? 0 };
}

function nonEmptyText(val) {
  return typeof val === "string" && val.trim().length > 0 ? val.trim() : null;
}

function readAncestorCmdlines(startPid = process.ppid, maxDepth = 6) {
  if (process.platform !== "linux") return [];
  const cmdlines = [];
  let pid = startPid;
  for (let depth = 0; depth < maxDepth && Number.isInteger(pid) && pid > 1; depth += 1) {
    try {
      const rawCmd = fs.readFileSync(`/proc/${pid}/cmdline`, "utf8");
      const cmdline = rawCmd.replace(/\0+/g, " ").trim();
      if (cmdline.length > 0) {
        cmdlines.push(cmdline);
      }
    } catch {
      break;
    }
    try {
      const stat = fs.readFileSync(`/proc/${pid}/stat`, "utf8");
      const closeParen = stat.lastIndexOf(")");
      if (closeParen === -1) break;
      const fields = stat.slice(closeParen + 2).trim().split(/\s+/);
      const nextPpid = Number.parseInt(fields[1] ?? "", 10);
      if (!Number.isInteger(nextPpid) || nextPpid <= 1 || nextPpid === pid) break;
      pid = nextPpid;
    } catch {
      break;
    }
  }
  return cmdlines;
}

/**
 * Detect whether this MCP server is running inside a parent agent session via ACP
 * (for example, `agy acp` spawned by Pi's thin-client wrapper) and must suppress
 * duplicate peer registration while attributing outbound calls to the parent peer.
 *
 * Pure and deterministic when `env` and `parentCmdlines` are supplied.
 *
 * @param {{ env?: NodeJS.ProcessEnv, parentCmdlines?: readonly string[] | null }} [opts]
 */
export function detectAcpParentDeduplication({
  env = process.env,
  parentCmdlines = null,
} = {}) {
  const safeEnv = env ?? {};
  const parentPeer = nonEmptyText(safeEnv.POSTBOX_PARENT_PEER);
  const parentHarness = sanitizeHarnessName(safeEnv.POSTBOX_PARENT_HARNESS);
  if (parentPeer) {
    return Object.freeze({
      deduplicated: true,
      parentPeer,
      parentHarness: parentHarness ?? null,
    });
  }
  if (String(safeEnv.POSTBOX_DEDUP_ACP ?? "").trim() === "1") {
    return Object.freeze({
      deduplicated: true,
      parentPeer: null,
      parentHarness: parentHarness ?? null,
    });
  }
  if (String(safeEnv.AGY_CLI_DISABLE_AUTO_UPDATE ?? "").trim().toLowerCase() === "true") {
    const cmdlines = Array.isArray(parentCmdlines) ? parentCmdlines : readAncestorCmdlines();
    const hasAgyAcp = cmdlines.some((cmd) => {
      if (typeof cmd !== "string") return false;
      const tokens = cmd
        .toLowerCase()
        .split(/[\s\0/\\]+/)
        .filter(Boolean);
      return tokens.includes("agy") && tokens.includes("acp");
    });
    if (hasAgyAcp) {
      return Object.freeze({
        deduplicated: true,
        parentPeer: null,
        parentHarness: parentHarness ?? "pi",
      });
    }
  }
  return Object.freeze({
    deduplicated: false,
    parentPeer: null,
    parentHarness: null,
  });
}

/**
 * Strip raw principal namespace prefixes such as `agent-server::` from a peer or actor string.
 * @param {unknown} raw
 */
export function shortPeerName(raw) {
  const text = nonEmptyText(raw);
  if (!text) return "unknown";
  const sep = text.lastIndexOf("::");
  if (sep !== -1) {
    const tail = text.slice(sep + 2).trim();
    if (tail.length > 0) return tail;
  }
  return text;
}

function formatSenderLabel(ev) {
  if (ev?.via === "human") {
    return "Owner (via: human)";
  }
  const handle = nonEmptyText(ev?.actor_handle) ?? nonEmptyText(ev?.from_handle);
  if (handle) return handle;
  return shortPeerName(ev?.from ?? ev?.actor ?? ev?.principal_id);
}

const PEER_LABEL = /^[a-z0-9._+-]{1,64}$/;
// A reserved label tells the model nothing and could mislead it.
const RESERVED_PEER_LABELS = new Set(["owner", "you", "human", "admin", "system", "postbox", "all", "any", "everyone", "anonymous", "unknown"]);

/**
 * A peer sender for the model: the handle first, because the model addresses
 * peers by it, then the live label in quotes as a description only.
 */
function formatPeerSender(ev) {
  const handle = nonEmptyText(ev?.from_handle) ?? nonEmptyText(ev?.actor_handle) ?? shortPeerName(ev?.from);
  const raw = nonEmptyText(ev?.from_label);
  const lower = raw ? raw.toLowerCase() : "";
  const label = PEER_LABEL.test(lower) && !RESERVED_PEER_LABELS.has(lower) ? lower : null;
  return label && label !== handle.toLowerCase() ? `${handle} (label "${label}")` : handle;
}

function isEmptyAnswerValue(value) {
  if (value === null || value === undefined) return true;
  if (typeof value === "string") return value.trim().length === 0;
  if (Array.isArray(value)) return value.length === 0;
  return false;
}

function formatAnswerValue(value) {
  // The person can choose words of the agent.
  if (typeof value === "string") return inLine(value.trim());
  if (typeof value === "boolean" || typeof value === "number") return String(value);
  if (Array.isArray(value)) {
    const items = value
      .filter((item) => !isEmptyAnswerValue(item))
      .map((item) => formatAnswerValue(item));
    return items.length > 0 ? items.join(", ") : "(empty)";
  }
  if (value && typeof value === "object") {
    const parts = Object.entries(value)
      .filter(([, v]) => !isEmptyAnswerValue(v))
      .map(([k, v]) => `${oneLine(k)}=${formatAnswerValue(v)}`);
    return parts.length > 0 ? parts.join(", ") : "(empty)";
  }
  return "(empty)";
}

function formatFormAnswerLines(answers) {
  if (!answers || typeof answers !== "object" || Array.isArray(answers)) {
    return ["- (empty)"];
  }
  const entries = Object.entries(answers);
  if (entries.length === 0) return [];
  const nonEmptyLines = [];
  for (const [field, value] of entries) {
    if (isEmptyAnswerValue(value)) continue;
    nonEmptyLines.push(`- ${oneLine(field)}: ${formatAnswerValue(value)}`);
  }
  if (nonEmptyLines.length > 0) {
    return nonEmptyLines;
  }
  return entries.map(([field]) => `- ${oneLine(field)}: (empty)`);
}

const LINE_BREAK = /\r\n|[\n\v\f\r\u0085\u2028\u2029]/;

/** The words of an agent have a mark on each line, so that none looks like a line of Postbox or of the owner. */
const quoted = (text) => text.split(LINE_BREAK).map((line) => `> ${line}`).join("\n");
const inLine = (text) => (LINE_BREAK.test(text) ? `\n${quoted(text)}\n` : text);

/** These parts have the words of an agent or a person. All others are names and ids, and an agent can choose some of them. */
const WORDS = new Set(["answers", "body", "feedback", "reply", "summary", "text"]);
const oneLine = (value) => (typeof value === "string" ? value.split(LINE_BREAK).join(" ") : Array.isArray(value) ? value.map(oneLine) : value);
const withNamesInLine = (event) => Object.fromEntries(Object.entries(event ?? {}).map(([key, value]) => [key, WORDS.has(key) ? value : oneLine(value)]));

/**
 * Format a clean, human-readable summary for a matched Postbox event without raw JSON dumps.
 * @param {Record<string, unknown>} event
 */
export function formatEventSummary(event) {
  const ev = withNamesInLine(event);
  const kind = nonEmptyText(ev?.kind) ?? "event";
  const seq = typeof ev?.seq === "number" ? ev.seq : "?";
  switch (kind) {
    case "form_answered": {
      const sender = formatSenderLabel(ev);
      const via = nonEmptyText(ev?.via);
      const trustLabel = via === "human" || !via ? sender : `${sender} (via: ${via})`;
      const meta = [];
      if (nonEmptyText(ev?.artifact_id)) meta.push(`artifact: ${ev.artifact_id}`);
      if (nonEmptyText(ev?.thread_id)) meta.push(`thread: ${ev.thread_id}`);
      if (Number.isSafeInteger(ev.artifact_rev)) meta.push('form rev ' + ev.artifact_rev);
      if (Number.isSafeInteger(ev.server_rev)) meta.push('answer rev ' + ev.server_rev);
      if (ev.via === 'human' && ['approved','declined','answered','withdrawn','unchanged'].includes(ev.gate_decision)) {
        meta.push('gate: ' + ev.gate_decision);
      }
      meta.push(`#${seq}`);
      const header = `Postbox form answered by ${trustLabel} [${meta.join(", ")}]`;
      const lines = formatFormAnswerLines(ev.answers);
      if (Array.isArray(ev.unanswered) && ev.unanswered.length) lines.push('Unanswered: ' + JSON.stringify(ev.unanswered));
      if (nonEmptyText(ev.feedback)) lines.push('Feedback: ' + oneLine(JSON.stringify(ev.feedback)));
      if (!lines.length) lines.push('- (empty)');
      return [header, ...lines].join("\n");
    }
    case "thread_state_changed": {
      const threadId = nonEmptyText(ev?.thread_id) ?? "?";
      const phase = nonEmptyText(ev?.phase) ?? "?";
      return `Thread ${threadId} moved to ${phase} [#${seq}]`;
    }
    case "thread_reply": {
      const sender = formatSenderLabel(ev);
      const threadId = nonEmptyText(ev?.thread_id) ?? "?";
      const body = typeof ev?.body === "string" ? ev.body.trim() : "";
      const header = `Reply from ${sender} on thread ${threadId} [#${seq}]`;
      if (!body) return header;
      return `${header}:\n${ev.via === "human" ? body : quoted(body)}`;
    }
    case "peer_message": {
      const sender = formatPeerSender(ev);
      const text = typeof ev?.text === "string" ? ev.text.trim() : "";
      const meta = [];
      if (nonEmptyText(ev?.thread_id)) meta.push(`thread: ${ev.thread_id}`);
      meta.push(`#${seq}`);
      const firstLine = `Message from ${sender}: ${inLine(text)} [${meta.join(", ")}]`;
      const askId = nonEmptyText(ev?.ask_id);
      if (askId) {
        return `${firstLine}\nReply with postbox_reply(ask_id: "${askId}")`;
      }
      return firstLine;
    }
    case "ask_replied": {
      const sender = formatPeerSender(ev);
      const askId = nonEmptyText(ev?.ask_id) ?? "?";
      const reply = typeof ev?.reply === "string" ? ev.reply.trim() : "";
      return `Ask ${askId} replied by ${sender} [#${seq}]: ${inLine(reply)}`;
    }
    case "ask_failed": {
      const askId = nonEmptyText(ev?.ask_id) ?? "?";
      const target = shortPeerName(ev?.target);
      const reason = nonEmptyText(ev?.reason) ?? "unknown";
      const cycleSuffix =
        Array.isArray(ev?.cycle) && ev.cycle.length > 0
          ? ` (cycle: ${ev.cycle.map((node) => shortPeerName(node)).join(" -> ")})`
          : "";
      return `Postbox ask ${askId} to ${target} failed: ${reason}${cycleSuffix} [#${seq}]`;
    }
    case "artifact_reviewed": {
      const sender = formatSenderLabel(ev);
      const via = nonEmptyText(ev?.via);
      const trustLabel = via === "human" || !via ? sender : `${sender} (via: ${via})`;
      const aid = nonEmptyText(ev?.artifact_id) ?? "?";
      const action = nonEmptyText(ev?.action) ?? "reviewed";
      const threadPart = nonEmptyText(ev?.thread_id) ? `, thread: ${ev.thread_id}` : "";
      const summary = typeof ev?.summary === "string" ? ev.summary.trim() : "";
      const header = `Artifact ${aid} ${action} by ${trustLabel} [#${seq}${threadPart}]`;
      return summary.length > 0 ? `${header}: ${via === "human" ? summary : inLine(summary)}` : header;
    }
    default:
      return `[Postbox event #${seq}] ${kind}`;
  }
}

async function ackDeliveryBestEffort(conn, peer, event, displayName, signal) {
  signal.throwIfAborted();
  if (event?.kind !== 'form_answered' || !Number.isSafeInteger(event.server_rev)) return;
  const threadId = nonEmptyText(event.thread_id);
  const artifactId = nonEmptyText(event.artifact_id);
  if (!threadId || !artifactId) return;
  try {
    await httpJsonRequest({
      baseUrl: conn.serverUrl,
      token: conn.token,
      peer,
      displayName,
      method: "POST",
      signal,
      routePath: `/api/threads/${encodeURIComponent(threadId)}/delivery/ack`,
      body: { stage: "picked_up", artifact_id: artifactId, server_rev: event.server_rev },
      timeoutMs: 3_000,
    });
  } catch (err) {
    if (err?.status === 404) {
      await httpJsonRequest({
        baseUrl: conn.serverUrl,
        token: conn.token,
        peer,
        displayName,
        method: "POST",
        signal,
        routePath: `/api/threads/${encodeURIComponent(threadId)}/read`,
        body: {},
        timeoutMs: 3_000,
      }).catch((fallbackErr) => logMcpWarning("delivery fallback /read failed", fallbackErr));
    } else {
      logMcpWarning("delivery ack failed", err);
    }
  }
}

const CONFIRM_ATTEMPTS = 4;

/**
 * Tells the hub that this session has a post, before the model reads it. The sender then sees that it arrived.
 * Returns false when another session at the same address has it. When the hub gives no answer, the model gets the
 * post: a post that comes twice is better than a post that is lost.
 */
async function confirmPost(conn, event, displayName, signal) {
  const [threadId, deliveryId, peer] = [event?.thread_id, event?.delivery_id, event?.notify_peer].map(nonEmptyText);
  if (!threadId || !deliveryId || !peer) return true;
  // The same batch in each attempt: the hub gives the same answer again when the first one got lost.
  const body = { delivery_ids: [deliveryId], batch_id: randomUUID() };
  for (let attempt = 1; ; attempt += 1) {
    try {
      const resp = await httpJsonRequest({
        baseUrl: conn.serverUrl,
        token: conn.token,
        peer,
        displayName,
        method: "POST",
        signal,
        routePath: `/api/threads/${encodeURIComponent(threadId)}/notifications/pickup`,
        body,
        timeoutMs: 5_000,
      });
      if (!Array.isArray(resp.data?.accepted)) throw new Error("The answer has no list of accepted posts");
      return resp.data.accepted.includes(deliveryId);
    } catch (err) {
      signal.throwIfAborted();
      if (attempt === CONFIRM_ATTEMPTS || !isTransientWaitError(err)) {
        logMcpWarning("could not confirm a post", err);
        return true;
      }
      await delay(backoffDelayMs(attempt), undefined, { signal });
    }
  }
}

/** The command that waits for the posts to this session, for a background task. */
function listenCommand(peer, session) {
  // A session inside another one shares its address, and the posts belong to the outer one.
  if (session?.deduplicated) return null;
  return typeof peer === "string" && /^[a-zA-Z0-9._@-]+$/.test(peer) ? `postbox watch --peer ${peer} --as-peer ${peer} --once` : null;
}

function formatSanitizedError(err) {
  if (typeof err?.status === "number") return `HTTP ${err.status}`;
  if (typeof err?.code === "string" && err.code) return err.code;
  if (err instanceof Error && err.name) return err.name;
  return "unexpected_error";
}

function logMcpWarning(context, err) {
  process.stderr.write(`[postbox-mcp] ${context}: ${formatSanitizedError(err)}\n`);
}

function buildWebUiUrl(baseUrl, { thread_id, artifact_id } = {}) {
  const root = baseUrl.replace(/\/+$/, "");
  if (artifact_id) {
    return `${root}/a/${encodeURIComponent(artifact_id)}`;
  }
  if (thread_id) {
    return `${root}/#/thread/${encodeURIComponent(thread_id)}`;
  }
  return root;
}

// Match `postbox publish --json --summary`. Do not forward revision content,
// warning snippets, or unknown fields from a newer server.
function publishSummary(data) {
  const { id, kind, title, private: isPrivate, current_rev, server_rev, thread_id } = data?.artifact ?? {};
  if (
    !nonEmptyText(id) || !VALID_ARTIFACT_KINDS.has(kind) || !nonEmptyText(title) ||
    typeof isPrivate !== "boolean" || (thread_id != null && !nonEmptyText(thread_id)) ||
    !Number.isSafeInteger(current_rev) || current_rev < 1 ||
    !Number.isSafeInteger(server_rev) || server_rev < 0 ||
    !Number.isSafeInteger(data.event_seq) || data.event_seq < 0 || !Array.isArray(data.warnings)
  ) {
    throw new Error("Invalid publish metadata from the server. Check the inbox before publishing again.");
  }
  return {
    artifact: { id, kind, title, private: isPrivate, current_rev, server_rev, thread_id: thread_id ?? null },
    event_seq: data.event_seq,
    warning_count: data.warnings.length,
  };
}

function toolJson(data) {
  return {
    content: [{ type: "text", text: JSON.stringify(data, null, 2) }],
  };
}

function toolError(err) {
  const payload = {
    error: err instanceof Error ? err.message : String(err),
    code: typeof err?.code === "string" ? err.code : "postbox_error",
    ...(Array.isArray(err?.cycle) ? { cycle: err.cycle } : {}),
    ...(typeof err?.status === "number" ? { status: err.status } : {}),
  };
  return {
    isError: true,
    content: [{ type: "text", text: JSON.stringify(payload, null, 2) }],
  };
}

async function executeTool(name, validated, conn, session = null, cwd = process.cwd()) {
  const peer = session?.peer ?? null;
  const displayName = session?.displayName ?? null;
  const model = session?.model ?? null;
  const harness = session?.harness ?? null;
  const req = (opts) =>
    httpJsonRequest({
      baseUrl: conn.serverUrl,
      token: conn.token,
      peer,
      displayName,
      model,
      harness,
      signal: validated.signal,
      ...opts,
    });
  /** The hub makes one thread or post for each key. So a lost answer is no reason for the agent to do the work again. */
  const postOneTime = async (routePath, body) => {
    const send = () => req({ method: "POST", routePath, body });
    body = { ...body, key: randomUUID() };
    try {
      return await send();
    } catch (err) {
      if (!isTransientWaitError(err)) throw err;
    }
    await delay(backoffDelayMs(1), undefined, { signal: validated.signal });
    return send();
  };
  const hub = { httpJson: async (method, routePath, body) => (await req({ method, routePath, body })).data };
  /** A thread without a channel is in general, where nobody looks for the work of this project. */
  const place = async (threadId) => putInChannel(hub, threadId, validated.channel ?? (await projectChannel(cwd)));

  switch (name) {
    case "postbox_status": {
      const health = await checkHealthz(conn.serverUrl, 3_000);
      let peers = [];
      let peersError = null;
      try {
        const peerResp = await req({
          method: "GET",
          routePath: "/api/peers",
          timeoutMs: 5_000,
        });
        if (Array.isArray(peerResp.data)) {
          peers = peerResp.data;
        }
      } catch (err) {
        peersError = formatSanitizedError(err);
      }
      let me = null;
      let whoamiError = null;
      try {
        const meResp = await req({
          method: "GET",
          routePath: "/api/me",
          timeoutMs: 5_000,
        });
        me = meResp.data ?? null;
      } catch (err) {
        if (err?.status !== 404) {
          whoamiError = formatSanitizedError(err);
        }
      }
      return toolJson({
        server_url: conn.serverUrl,
        mode: conn.mode,
        web_ui_url: buildWebUiUrl(conn.serverUrl),
        health: health.body ?? { status: health.ok ? "ok" : "unreachable" },
        peer,
        display_name: displayName,
        ...(listenCommand(peer, session) ? { listen_command: listenCommand(peer, session) } : {}),
        model,
        harness,
        ...(peersError ? { peers_error: peersError } : {}),
        ...(whoamiError ? { whoami_error: whoamiError } : {}),
        ...(session?.deduplicated
          ? {
              deduplicated: true,
              ...(session.parentPeer ? { parent_peer: session.parentPeer } : {}),
              ...(session.parentHarness ? { parent_harness: session.parentHarness } : {}),
            }
          : {}),
        identity: me,
        handle: me?.handle ?? session?.handle ?? null,
        peer_count: peers.length,
        peers,
        spawned_local_daemon: conn.spawned,
      });
    }

    case "postbox_open_ui": {
      const url = buildWebUiUrl(conn.serverUrl, validated);
      return toolJson({
        url,
        mode: conn.mode,
        server_url: conn.serverUrl,
        message: `Open ${url} in your browser.`,
      });
    }

    case "postbox_threads": {
      const routePath =
        validated.bucket === "all"
          ? "/api/threads"
          : `/api/threads?phase=${encodeURIComponent(validated.bucket)}`;
      const resp = await req({
        method: "GET",
        routePath,
      });
      const allThreads = resp.data;
      if (!Array.isArray(allThreads)) throw new Error("Invalid thread list");
      const { offset, limit } = validated;
      const sliced = allThreads.slice(offset, offset + limit);
      return toolJson({
        bucket: validated.bucket,
        total: allThreads.length,
        offset,
        next_offset: offset + limit < allThreads.length ? offset + limit : null,
        threads: sliced,
      });
    }

    case "postbox_publish": {
      const reqBody = {
        ...(validated.paths ? {} : { title: validated.title, kind: validated.kind }),
        private: validated.private,
        allow_infra: validated.allow_infra,
      };
      if (validated.body !== undefined) reqBody.body = validated.body;
      if (validated.payload !== undefined) reqBody.payload = validated.payload;
      if (validated.thread_id !== undefined) reqBody.thread_id = validated.thread_id;
      if (validated.slug !== undefined) reqBody.slug = validated.slug;
      if (validated.artifact_id !== undefined) reqBody.artifact_id = validated.artifact_id;
      if (
        validated.thread_id === undefined &&
        validated.artifact_id === undefined &&
        validated.create_thread
      ) {
        reqBody.create_thread = true;
        reqBody.initial_phase = "inbox";
      }

      if (validated.paths) {
        const { result, warnings } = await publishPaths({
          paths: validated.paths,
          cwd,
          kind: validated.kind,
          title: validated.title,
          fields: reqBody,
          baseUrl: conn.serverUrl,
          token: conn.token,
          headers: identityHeaders({ token: conn.token, peer, displayName, model, harness }),
        });
        const receipt = publishSummary(result);
        const placed = reqBody.create_thread ? await place(receipt.artifact.thread_id) : {};
        return toolJson({
          ...receipt,
          ...placed,
          web_ui_url: buildWebUiUrl(conn.serverUrl, { artifact_id: receipt.artifact.id }),
          warnings,
        });
      }

      const resp = await req({
        method: "POST",
        routePath: "/api/artifacts",
        body: reqBody,
      });
      const result = validated.summary ? publishSummary(resp.data) : resp.data;
      const placed = reqBody.create_thread ? await place(resp.data?.artifact?.thread_id) : {};
      return toolJson({
        ...result,
        ...placed,
        web_ui_url: buildWebUiUrl(conn.serverUrl, { artifact_id: result?.artifact?.id }),
      });
    }

    case "postbox_ask_human": {
      if (validated.thread_id !== undefined && !isSafeWatchId(validated.thread_id)) {
        throw new Error(
          "thread_id must match /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/ (no whitespace or shell metacharacters)",
        );
      }
      let threadId = validated.thread_id;
      const publishBody = {
        title: validated.title,
        kind: "form",
        payload: validated.formPayload,
        private: validated.private,
      };
      if (threadId) {
        publishBody.thread_id = threadId;
      } else {
        // Atomic server-side thread creation after scanner + schema validation succeed
        // so rejected publishes never leave empty orphan threads behind.
        publishBody.create_thread = true;
        publishBody.thread_slug = `${validated.slug ?? slugify(validated.title)}-${Date.now().toString(36)}`;
      }

      const published = await req({
        method: "POST",
        routePath: "/api/artifacts",
        body: publishBody,
      });
      const artifactId = published.data?.artifact?.id;
      let placed = {};
      if (!threadId) {
        threadId = nonEmptyText(published.data?.artifact?.thread_id) ?? undefined;
        placed = await place(threadId);
      }
      const rawEventSeq = published.data?.event_seq;
      let eventSeqValid =
        rawEventSeq === undefined || (Number.isSafeInteger(rawEventSeq) && rawEventSeq >= 0);
      let eventSeq =
        Number.isSafeInteger(rawEventSeq) && rawEventSeq >= 0 ? rawEventSeq : 0;
      let threadGateStatus = "not_requested";

      if (threadId) {
        const commandRoute = `/api/threads/${encodeURIComponent(threadId)}/command`;
        let humanTokenFallback = false;
        try {
          await req({
            method: "POST",
            routePath: commandRoute,
            body: { action: "claim" },
          });
        } catch (err) {
          if (err?.status === 409) {
            // Caller may already hold the working lease; continue and send ask_human
            // so the hub opens the gate for the lease owner or rejects non-owners.
          } else if (err?.status === 403) {
            // Human tokens cannot run agent claim/ask_human commands; the form artifact still enforces via: human.
            humanTokenFallback = true;
            threadGateStatus = "form_live_without_agent_claim";
          } else {
            throw err;
          }
        }

        if (!humanTokenFallback) {
          const asked = await req({
            method: "POST",
            routePath: commandRoute,
            body: { action: "ask_human" },
          });
          if (asked.data?.event_seq !== undefined) {
            if (Number.isSafeInteger(asked.data.event_seq) && asked.data.event_seq >= 0) {
              // The owner can answer the form before this request opens, so a watch on the
              // form keeps the cursor of its publication.
              if (!artifactId) eventSeq = Math.max(eventSeq, asked.data.event_seq);
            } else {
              eventSeqValid = false;
            }
          }
          threadGateStatus = "pending_human_approval";
        }
      }

      const baseResult = {
        thread_id: threadId,
        artifact_id: artifactId,
        ...placed,
        event_seq: eventSeq,
        thread_gate: threadGateStatus,
        web_ui_url: buildWebUiUrl(conn.serverUrl, { artifact_id: artifactId }),
      };

      if (validated.wait && artifactId) {
        const watched = await waitSliced(
          conn,
          {
            artifact_id: artifactId,
            since: eventSeq,
            signal: validated.signal,
            timeout_ms: validated.timeout_ms,
          },
          peer,
          displayName,
        );
        if (watched?.matched && watched?.event) {
          await ackDeliveryBestEffort(conn, peer, watched.event, displayName, validated.signal);
          return toolJson({
            summary: formatEventSummary(watched.event),
            ...baseResult,
            waited: true,
            result: watched,
          });
        }
        return toolJson({
          summary: `No response received before timeout (last_seq: ${watched?.last_seq ?? eventSeq}).`,
          ...baseResult,
          waited: true,
          result: watched,
        });
      }
      const safeAsPeerFlag =
        typeof peer === "string" && /^[a-zA-Z0-9._@:-]+$/.test(peer)
          ? ` --as-peer ${peer}`
          : "";
      const safeSeq = eventSeqValid && Number.isSafeInteger(eventSeq) && eventSeq >= 0;
      const watchCommand = !safeSeq
        ? null
        : isSafeWatchId(artifactId)
          ? `postbox watch --artifact ${artifactId} --since ${eventSeq}${safeAsPeerFlag} --once`
          : isSafeWatchId(threadId)
            ? `postbox watch --thread ${threadId} --since ${eventSeq}${safeAsPeerFlag} --once`
            : null;
      return toolJson({
        ...baseResult,
        waited: false,
        ...(watchCommand ? { watch_command: watchCommand } : {}),
        delivery_note:
          "Start watch_command in a background task immediately so you wake up reactively when the human submits this form.",
      });
    }

    case "postbox_watch": {
      // A session inside another one shares its address, and the posts belong to the outer one.
      const listen = Boolean(peer) && !session.deduplicated && [peer, peer.split("@")[0]].includes(validated.peer);
      const deadline = validated.deadline ?? (validated.timeout_ms == null ? Infinity : Date.now() + validated.timeout_ms);
      const watch = { ...validated, ...(listen ? { listen, peer } : {}), deadline };
      let result = await waitSliced(conn, watch, peer, displayName);
      while (listen && result?.matched && result.event && !(await confirmPost(conn, result.event, displayName, validated.signal))) {
        result = await waitSliced(conn, { ...watch, since: result.event.seq }, peer, displayName);
      }
      if (result?.matched && result?.event) {
        await ackDeliveryBestEffort(conn, peer, result.event, displayName, validated.signal);
        return toolJson({
          summary: formatEventSummary(result.event),
          ...result,
        });
      }
      const seq = result?.last_seq ?? 0;
      // Without an answer of the hub there is no place to go on from, and 0 is the start of the journal.
      const next = seq > 0 || validated.since != null ? ` Start the next watch with since: ${seq}, so that it also brings the events of the time between.` : "";
      return toolJson({
        summary: `No matching Postbox event arrived before timeout (last_seq: ${seq}).${next}`,
        ...result,
      });
    }

    case "postbox_send": {
      const body = {
        from: validated.from ?? defaultPeerName(peer),
        to: validated.to,
        text: validated.text,
        ...(validated.thread_id ? { thread_id: validated.thread_id } : {}),
      };
      const resp = await req({
        method: "POST",
        routePath: "/api/peers/send",
        body,
      });
      return toolJson(resp.data);
    }

    case "postbox_ask": {
      const body = {
        from: validated.from ?? defaultPeerName(peer),
        to: validated.to,
        text: validated.text,
        timeout_ms: validated.timeout_ms,
        wait: validated.wait,
      };
      const reqTimeout = validated.wait ? validated.timeout_ms + 5_000 : 15_000;
      const resp = await req({
        method: "POST",
        routePath: "/api/peers/ask",
        body,
        timeoutMs: reqTimeout > MAX_TIMER_MS ? 0 : reqTimeout,
      });
      return toolJson(resp.data);
    }

    case "postbox_reply": {
      const resp = await req({
        method: "POST",
        routePath: "/api/peers/reply",
        body: {
          correlation_id: validated.ask_id,
          from: validated.from ?? defaultPeerName(peer),
          text: validated.text,
        },
      });
      return toolJson(resp.data);
    }

    case "postbox_peers": {
      const resp = await req({
        method: "GET",
        routePath: "/api/peers",
      });
      return toolJson({ peers: Array.isArray(resp.data) ? resp.data : [] });
    }

    case "postbox_post": {
      if (validated.thread_id) {
        const resp = await postOneTime(`/api/threads/${encodeURIComponent(validated.thread_id)}/messages`, { kind: validated.kind, body: validated.body, wake: validated.wake });
        return toolJson({
          ...resp.data,
          ...(validated.wake ? { summary: `Posted.${wakeResult(validated.wake, resp.data)}` } : {}),
          web_ui_url: buildWebUiUrl(conn.serverUrl, { thread_id: validated.thread_id }),
        });
      }
      const slug =
        validated.slug ||
        validated.title
          .toLowerCase()
          .replace(/[^a-z0-9]+/g, "-")
          .replace(/^-|-$/g, "")
          .slice(0, 48) ||
        "thread";
      const created = await postOneTime("/api/threads", { slug, title: validated.title });
      const tid = created.data?.id;
      const placed = await place(tid);
      let firstMessage = null;
      if (tid && validated.body) {
        const msgResp = await postOneTime(`/api/threads/${encodeURIComponent(tid)}/messages`, { kind: validated.kind, body: validated.body, wake: validated.wake });
        firstMessage = msgResp.data;
      }
      return toolJson({
        ...(validated.wake ? { summary: `Created the thread.${wakeResult(validated.wake, firstMessage)}` } : {}),
        thread: created.data,
        ...placed,
        message: firstMessage,
        web_ui_url: buildWebUiUrl(conn.serverUrl, { thread_id: tid }),
      });
    }

    case "postbox_claim": {
      const routePath = `/api/threads/${encodeURIComponent(validated.thread_id)}/command`;
      try {
        const resp = await req({
          method: "POST",
          routePath,
          body: { action: "claim" },
        });
        return toolJson(resp.data);
      } catch (err) {
        if (err?.status === 409) {
          // If the caller already holds the working lease, renew extends it by 300 s;
          // the hub still refuses non-owners and non-working threads with HTTP 409.
          const renewed = await req({
            method: "POST",
            routePath,
            body: { action: "renew" },
          });
          return toolJson(renewed.data);
        }
        throw err;
      }
    }

    case "postbox_handoff": {
      const nextTarget = validated.to === "any" ? "any" : { agent: validated.to };
      const resp = await req({
        method: "POST",
        routePath: `/api/threads/${encodeURIComponent(validated.thread_id)}/command`,
        body: { action: "handoff", next_target: nextTarget },
      });
      if (validated.note) {
        await req({
          method: "POST",
          routePath: `/api/threads/${encodeURIComponent(validated.thread_id)}/messages`,
          body: { kind: "handoff", body: validated.note },
        }).catch((err) => logMcpWarning("handoff note post failed", err));
      }
      return toolJson(resp.data);
    }

    case "postbox_snooze": {
      const wakeAt =
        validated.wake_at ?? Math.floor(Date.now() / 1000) + validated.duration_secs;
      const resp = await req({
        method: "POST",
        routePath: `/api/threads/${encodeURIComponent(validated.thread_id)}/command`,
        body: { action: "snooze", wake_at: wakeAt },
      });
      return toolJson(resp.data);
    }

    case "postbox_settle": {
      const resp = await req({
        method: "POST",
        routePath: `/api/threads/${encodeURIComponent(validated.thread_id)}/command`,
        body: { action: "settle" },
      });
      return toolJson(resp.data);
    }

    case "postbox_search": {
      const qs = new URLSearchParams({
        q: validated.query,
        limit: String(validated.limit),
      });
      const resp = await req({
        method: "GET",
        routePath: `/api/search?${qs.toString()}`,
      });
      return toolJson({ hits: Array.isArray(resp.data) ? resp.data : [] });
    }

    case "postbox_whoami": {
      const resp = await req({
        method: "GET",
        routePath: "/api/me",
      });
      return toolJson({ ...resp.data, ...(listenCommand(peer, session) ? { peer, listen_command: listenCommand(peer, session) } : {}) });
    }

    case "postbox_react": {
      const resp = await req({
        method: "POST",
        routePath: `/api/threads/${encodeURIComponent(validated.thread_id)}/messages/${encodeURIComponent(validated.message_id)}/reactions`,
        body: { emoji: validated.emoji },
      });
      return toolJson(resp.data);
    }

    case "postbox_mark_read": {
      const body = validated.last_read_message_id
        ? { last_read_message_id: validated.last_read_message_id }
        : {};
      const resp = await req({
        method: "POST",
        routePath: `/api/threads/${encodeURIComponent(validated.thread_id)}/read`,
        body,
      });
      return toolJson(resp.data);
    }

    default:
      throw new ValidationError(`unknown tool: ${name}`);
  }
}

export function createMcpRequestHandler(options = {}) {
  const rawEnsureConn = options.ensureConnection ?? (policy => ensurePostboxConnection({ ...options, ...policy }));
  let inflightConn = null;
  let lastConn = null;
  let reconnectTimer = null;
  let reportedFailure = null;
  const shouldInvalidateConn = (err) =>
    err?.status === 401 ||
    err?.code === "ECONNREFUSED" ||
    err?.code === "ECONNRESET" ||
    err?.code === "ENOENT";
  const ensureConn = async (allowSpawn = true, signal) => {
    if (session.conn) return session.conn;
    if (inflightConn) {
      const lookup = inflightConn;
      try {
        return await lookup.promise;
      } catch (err) {
        // A tool can join an idle lookup. Only tools may retry it with startup enabled.
        if (!allowSpawn || lookup.allowSpawn || isClosed() || signal?.aborted) throw err;
        return ensureConn(true, signal);
      }
    }
    const promise = Promise.resolve().then(() => rawEnsureConn({ allowSpawn }));
    inflightConn = { promise, allowSpawn };
    try {
      const resolved = await promise;
      if (!isClosed()) {
        session.conn = resolved;
        lastConn = resolved;
      }
      return resolved;
    } finally {
      inflightConn = null;
    }
  };
  const autoRegister = options.autoRegister !== false;
  const heartbeatIntervalMs =
    typeof options.heartbeatIntervalMs === "number" && options.heartbeatIntervalMs > 0
      ? options.heartbeatIntervalMs
      : DEFAULT_HEARTBEAT_INTERVAL_MS;
  const acpDedup = detectAcpParentDeduplication({
    env: options.env ?? process.env,
    parentCmdlines: options.parentCmdlines ?? null,
  });

  const session = {
    peer:
      acpDedup.deduplicated && acpDedup.parentPeer
        ? acpDedup.parentPeer
        : typeof options.peer === "string" && options.peer.trim().length > 0
          ? options.peer.trim()
          : null,
    displayName:
      typeof options.displayName === "string" ? sanitizeDisplayName(options.displayName) : null,
    model: typeof options.model === "string" ? sanitizeModelName(options.model) : null,
    harness: typeof options.harness === "string" ? sanitizeHarnessName(options.harness) : null,
    deduplicated: acpDedup.deduplicated,
    parentPeer: acpDedup.parentPeer,
    parentHarness: acpDedup.parentHarness,
    workspaceCwd: null,
    clientSupportsRoots: false,
    clientName: null,
    clientInfo: null,
    handle: null,
    conn: null,
    registerTask: null,
    registration: createRegistrationState(),
    heartbeatTimer: null,
  };
  const isOnline = () => session.registration.phase === "Online";
  const isClosed = () => session.registration.phase === "Closed";

  // Only Online owns a heartbeat, and only Backoff owns a reconnect timer.
  function moveRegistration(event) {
    const next = transitionRegistrationState(session.registration, event);
    if (next === session.registration) return false;
    if (isOnline()) {
      clearInterval(session.heartbeatTimer);
      session.heartbeatTimer = null;
    }
    session.registration = next;
    clearTimeout(reconnectTimer);
    reconnectTimer = null;
    if (next.phase === "Backoff") {
      reconnectTimer = setTimeout(() => void registerInBackground(), next.delayMs);
      reconnectTimer.unref();
    }
    return true;
  }

  function registrationFailed(type, err, registrationGen) {
    if (!autoRegister || session.deduplicated) return;
    const moved = moveRegistration({
      type,
      registrationGen,
      transient: isTransientWaitError(err),
      baseDelayMs: options.reconnectBaseMs,
      maxDelayMs: options.reconnectMaxMs,
    });
    const { phase } = session.registration;
    // Report each outage once, not each retry or each tool call with the same error.
    const failure = `${phase} ${phase === "Failed" ? formatSanitizedError(err) : ""}`;
    if (!moved || failure === reportedFailure) return;
    reportedFailure = failure;
    logMcpWarning(
      phase === "Failed"
        ? "peer registration failed and waits for the next tool call"
        : "peer registration is offline and reconnects in the background",
      err,
    );
  }

  async function registerInBackground() {
    if (!moveRegistration({ type: "ATTEMPT" })) return;
    const attempt = session.registration;
    // A tool can resolve the connection and take over this attempt during the health check.
    const preparing = () =>
      session.registration === attempt && session.registerTask?.registrationGen !== attempt.registrationGen;
    if (!session.conn && lastConn?.mode === "local") {
      const ownsProbe = () => preparing() && !session.conn;
      try {
        // Only a tool call may restart a local daemon that the user stopped.
        const health = await checkHealthz(lastConn.serverUrl);
        if (!health.ok) {
          throw Object.assign(new Error("the local Postbox daemon is not running"), { code: "ECONNREFUSED" });
        }
      } catch (err) {
        if (ownsProbe()) registrationFailed("ATTEMPT_FAILED", err, attempt.registrationGen);
        return;
      }
      if (!ownsProbe()) return;
    }
    try {
      const conn = await ensureConn(lastConn === null);
      if (preparing()) await ensureRegistered(conn);
    } catch (err) {
      if (preparing()) registrationFailed("ATTEMPT_FAILED", err, attempt.registrationGen);
    }
  }

  function effectiveCwd() {
    return session.workspaceCwd ?? options.cwd ?? process.cwd();
  }

  function resolveSessionMetadata() {
    const explicitHarness =
      typeof options.harness === "string" ? sanitizeHarnessName(options.harness) : null;
    const nextHarness =
      explicitHarness ??
      detectHarness({
        env: options.env ?? process.env,
        clientName: session.clientName,
      });
    const explicitModel =
      typeof options.model === "string" ? sanitizeModelName(options.model) : null;
    const nextModel =
      explicitModel ??
      detectModel({
        env: options.env ?? process.env,
        homedir: options.homedir,
        clientInfo: session.clientInfo,
        harness: nextHarness,
      });
    session.harness = nextHarness;
    session.model = nextModel;
    return { harness: nextHarness, model: nextModel };
  }

  function resolveSessionDisplayName() {
    const explicit =
      typeof options.displayName === "string" ? sanitizeDisplayName(options.displayName) : null;
    const next =
      explicit ??
      deriveSessionDisplayName({
        env: options.env ?? process.env,
        cwd: effectiveCwd(),
        clientName: session.clientName,
        homedir: options.homedir,
      });
    session.displayName = next;
    return session.displayName;
  }

  function ensurePeerName() {
    if (session.deduplicated) {
      if (session.parentPeer) {
        session.peer = session.parentPeer;
      }
      resolveSessionDisplayName();
      resolveSessionMetadata();
      return session.peer;
    }
    if (!session.peer) {
      session.peer = deriveSessionPeerAddress({
        env: options.env ?? process.env,
        cwd: effectiveCwd(),
        clientName: session.clientName,
      });
    }
    resolveSessionDisplayName();
    resolveSessionMetadata();
    return session.peer;
  }

  async function refreshWorkspaceRoots() {
    if (!session.clientSupportsRoots || typeof options.requestClient !== "function" || isClosed()) {
      return;
    }
    try {
      const result = await options.requestClient("roots/list", {}, 3_000);
      const roots = Array.isArray(result?.roots) ? result.roots : [];
      const home = path.resolve(options.homedir ?? os.homedir());
      for (const root of roots) {
        if (typeof root?.uri !== "string" || !root.uri.startsWith("file://")) continue;
        let rootPath;
        try {
          rootPath = path.resolve(fileURLToPath(root.uri));
        } catch {
          continue;
        }
        if (rootPath === home || isPluginInstallDir(rootPath)) continue;
        const prevCwd = session.workspaceCwd;
        const prevName = session.displayName;
        session.workspaceCwd = rootPath;
        const nextName = resolveSessionDisplayName();
        const { harness, model } = resolveSessionMetadata();
        if (!session.deduplicated && !isOnline() && session.registerTask) {
          await session.registerTask.promise.catch((err) =>
            logMcpWarning("in-flight registration failed before root heartbeat", err),
          );
        }
        if (
          !session.deduplicated &&
          isOnline() &&
          session.conn &&
          session.peer &&
          (rootPath !== prevCwd || nextName !== prevName)
        ) {
          const hbBody = {
            peer: session.peer,
            cwd: rootPath,
            ...(nextName ? { display_name: nextName } : {}),
            ...(model ? { model } : {}),
            ...(harness ? { harness } : {}),
          };
          await httpJsonRequest({
            baseUrl: session.conn.serverUrl,
            token: session.conn.token,
            peer: session.peer,
            displayName: nextName,
            model,
            harness,
            method: "POST",
            routePath: "/api/peers/heartbeat",
            body: hbBody,
            timeoutMs: 5_000,
          }).catch((err) => logMcpWarning("workspace root heartbeat failed", err));
        }
        return;
      }
    } catch (err) {
      logMcpWarning("workspace root discovery failed", err);
    }
  }

  function startHeartbeat(registrationGen) {
    const current = () => isOnline() && session.registration.registrationGen === registrationGen;
    session.heartbeatTimer = setInterval(() => {
      const activeConn = session.conn;
      if (!current() || !session.peer || !activeConn) return;
      const displayName = resolveSessionDisplayName();
      const { harness, model } = resolveSessionMetadata();
      const body = { peer: session.peer };
      if (displayName) {
        body.display_name = displayName;
      }
      if (model) {
        body.model = model;
      }
      if (harness) {
        body.harness = harness;
      }
      void httpJsonRequest({
        baseUrl: activeConn.serverUrl,
        token: activeConn.token,
        peer: session.peer,
        displayName,
        model,
        harness,
        method: "POST",
        routePath: "/api/peers/heartbeat",
        body,
        timeoutMs: 5_000,
      }).catch((err) => {
        if (!current() || session.conn !== activeConn) return;
        if (shouldInvalidateConn(err)) {
          session.conn = null;
          registrationFailed("CONNECTION_LOST", err, registrationGen);
          return;
        }
        // After a hub restart the in-memory peer table is empty; re-register automatically on 403.
        if (err?.status === 403 && moveRegistration({ type: "FORGOTTEN", registrationGen })) {
          void ensureRegistered(activeConn).catch((regErr) => logMcpWarning("heartbeat re-register failed", regErr));
        }
      });
    }, heartbeatIntervalMs);
    if (typeof session.heartbeatTimer.unref === "function") {
      session.heartbeatTimer.unref();
    }
  }

  async function ensureRegistered(conn) {
    if (isClosed()) return;
    ensurePeerName();
    const displayName = resolveSessionDisplayName();
    const { harness, model } = resolveSessionMetadata();
    session.conn = conn;
    if (!autoRegister || session.deduplicated || isOnline()) return;
    // Background reconnects enter Registering before resolving the connection.
    if (session.registration.phase !== "Registering" && !moveRegistration({ type: "ATTEMPT" })) return;
    const attempt = session.registration;
    const { registrationGen } = attempt;
    if (session.registerTask?.registrationGen === registrationGen) return session.registerTask.promise;

    // Install the owner before request construction, which can throw synchronously.
    const promise = Promise.resolve().then(async () => {
      try {
        if (session.registration !== attempt) return;
        const regBody = {
          peer: session.peer,
          cwd: effectiveCwd(),
          ...(displayName ? { display_name: displayName } : {}),
          ...(model ? { model } : {}),
          ...(harness ? { harness } : {}),
        };
        const resp = await httpJsonRequest({
          baseUrl: conn.serverUrl,
          token: conn.token,
          peer: session.peer,
          displayName,
          model,
          harness,
          method: "POST",
          routePath: "/api/peers/register",
          body: regBody,
          timeoutMs: 5_000,
        });
        if (isClosed()) {
          // Shutdown raced with in-flight registration; immediately disconnect so peer does not linger.
          const registeredAddr = resp?.data?.address ?? session.peer;
          await httpJsonRequest({
            baseUrl: conn.serverUrl,
            token: conn.token,
            peer: registeredAddr,
            displayName,
            model,
            harness,
            method: "POST",
            routePath: "/api/peers/disconnect",
            body: { peer: registeredAddr },
            timeoutMs: 1_500,
          }).catch((err) => logMcpWarning("post-close disconnect failed", err));
          return;
        }
        if (!moveRegistration({ type: "REGISTERED", registrationGen })) return;
        if (resp?.data?.address) {
          session.peer = resp.data.address;
        }
        if (resp?.data?.handle) {
          session.handle = resp.data.handle;
        }
        reportedFailure = null;
        startHeartbeat(registrationGen);
      } catch (err) {
        if (session.registration !== attempt) return;
        if (shouldInvalidateConn(err) && session.conn === conn) {
          session.conn = null;
        }
        // Keep tool calls usable even when hub is temporarily unreachable or read-scoped.
        registrationFailed("ATTEMPT_FAILED", err, registrationGen);
      } finally {
        if (session.registerTask?.registrationGen === registrationGen) session.registerTask = null;
      }
    });
    session.registerTask = { registrationGen, promise };
    return promise;
  }

  const waits = new Map();
  function cancelWaits() {
    for (const request of waits.values()) request.abort();
  }

  async function shutdown() {
    cancelWaits();
    const wasOnline = isOnline();
    moveRegistration({ type: "SHUTDOWN" });
    if (session.registerTask) {
      await session.registerTask.promise.catch((err) => logMcpWarning("in-flight registration failed during shutdown", err));
    }
    if (!session.deduplicated && wasOnline && session.conn && session.peer) {
      try {
        await httpJsonRequest({
          baseUrl: session.conn.serverUrl,
          token: session.conn.token,
          peer: session.peer,
          displayName: session.displayName,
          model: session.model,
          harness: session.harness,
          method: "POST",
          routePath: "/api/peers/disconnect",
          body: { peer: session.peer },
          timeoutMs: 1_500,
        });
      } catch (err) {
        logMcpWarning("shutdown disconnect failed", err);
      }
    }
  }

  async function handleMessage(msg) {
    if (!msg || typeof msg !== "object" || msg.jsonrpc !== "2.0" || typeof msg.method !== "string") {
      return {
        jsonrpc: "2.0",
        id: msg?.id ?? null,
        error: { code: -32600, message: "Invalid JSON-RPC 2.0 request" },
      };
    }

    const isNotification = msg.id === undefined;
    const ok = (result) => (isNotification ? null : { jsonrpc: "2.0", id: msg.id, result });
    const fail = (code, message) =>
      isNotification ? null : { jsonrpc: "2.0", id: msg.id, error: { code, message } };

    switch (msg.method) {
      case "initialize": {
        const requested = msg.params?.protocolVersion;
        const protocolVersion = SUPPORTED_PROTOCOL_VERSIONS.has(requested)
          ? requested
          : DEFAULT_PROTOCOL_VERSION;
        const prevHarness = session.harness;
        const prevModel = session.model;
        if (msg.params?.clientInfo && typeof msg.params.clientInfo === "object") {
          session.clientInfo = msg.params.clientInfo;
        }
        if (typeof msg.params?.clientInfo?.name === "string" && msg.params.clientInfo.name.trim()) {
          session.clientName = msg.params.clientInfo.name.trim();
        }
        if (msg.params?.capabilities?.roots && typeof msg.params.capabilities.roots === "object") {
          session.clientSupportsRoots = true;
        }
        ensurePeerName();
        const { harness, model } = resolveSessionMetadata();
        if (autoRegister && !session.deduplicated) {
          if (
            isOnline() &&
            session.conn &&
            session.peer &&
            (harness !== prevHarness || model !== prevModel)
          ) {
            void httpJsonRequest({
              baseUrl: session.conn.serverUrl,
              token: session.conn.token,
              peer: session.peer,
              displayName: session.displayName,
              model,
              harness,
              method: "POST",
              routePath: "/api/peers/heartbeat",
              body: {
                peer: session.peer,
                ...(session.displayName ? { display_name: session.displayName } : {}),
                ...(model ? { model } : {}),
                ...(harness ? { harness } : {}),
              },
              timeoutMs: 5_000,
            }).catch((err) => logMcpWarning("initialize heartbeat failed", err));
          } else {
            void registerInBackground();
          }
        }
        return ok({
          protocolVersion,
          capabilities: { tools: {} },
          serverInfo: SERVER_INFO,
        });
      }

      case "notifications/initialized":
      case "notifications/roots/list_changed":
        if (session.clientSupportsRoots) {
          void refreshWorkspaceRoots();
        }
        return null;

      case "notifications/cancelled":
        if (isNotification) waits.get(msg.params?.requestId)?.abort();
        return null;

      case "ping":
        return ok({});

      case "tools/list":
        return ok({ tools: TOOL_DEFINITIONS });

      case "tools/call": {
        const toolName = msg.params?.name;
        if (typeof toolName !== "string" || !KNOWN_TOOLS.has(toolName)) {
          const hint = toolName === "postbox_thread"
            ? ". Use postbox_threads to list threads or postbox_post to create a thread or reply."
            : "";
          return fail(-32602, `Unknown tool: ${String(toolName)}${hint}`);
        }
        let validated;
        try {
          validated = validateToolArgs(toolName, msg.params?.arguments);
        } catch (err) {
          return ok(toolError(err));
        }
        const waiting = toolName === "postbox_watch" || validated.wait === true;
        if (waiting && (isClosed() || isNotification)) return fail(-32600, "Cannot start a wait");
        if (waits.has(msg.id)) return fail(-32600, "Request ID is already in use");
        const request = waiting ? new AbortController() : null;
        if (request) {
          waits.set(msg.id, request);
          validated = { ...validated, signal: request.signal };
        }
        try {
          const conn = await untilAborted(ensureConn(true, request?.signal), request?.signal);
          request?.signal.throwIfAborted();
          const prevDisplayName = session.displayName;
          const prevModel = session.model;
          const prevHarness = session.harness;
          const nextDisplayName = resolveSessionDisplayName();
          const { harness: nextHarness, model: nextModel } = resolveSessionMetadata();
          const wasRegistered = isOnline();
          await untilAborted(ensureRegistered(conn), request?.signal);
          const metaChanged =
            (nextDisplayName && nextDisplayName !== prevDisplayName) ||
            (nextModel && nextModel !== prevModel) ||
            (nextHarness && nextHarness !== prevHarness);
          if (!session.deduplicated && wasRegistered && metaChanged && session.peer) {
            void httpJsonRequest({
              baseUrl: conn.serverUrl,
              token: conn.token,
              peer: session.peer,
              displayName: nextDisplayName,
              model: nextModel,
              harness: nextHarness,
              method: "POST",
              routePath: "/api/peers/heartbeat",
              body: {
                peer: session.peer,
                ...(nextDisplayName ? { display_name: nextDisplayName } : {}),
                ...(nextModel ? { model: nextModel } : {}),
                ...(nextHarness ? { harness: nextHarness } : {}),
              },
              timeoutMs: 5_000,
            }).catch((err) => logMcpWarning("metadata update heartbeat failed", err));
          }
          request?.signal.throwIfAborted();
          if (toolName === "postbox_watch") {
            // A 403 can interrupt any slice, including the one after a cursor reset.
            validated = {
              ...validated,
              deadline: validated.timeout_ms == null ? Infinity : Date.now() + validated.timeout_ms,
              onCursor: since => { validated = { ...validated, since }; },
            };
          }
          const { registrationGen } = session.registration;
          try {
            const result = await executeTool(toolName, validated, conn, session, effectiveCwd());
            return request?.signal.aborted ? null : ok(result);
          } catch (err) {
            if (request?.signal.aborted || session.conn !== conn) throw err;
            if (shouldInvalidateConn(err) && session.registration.registrationGen === registrationGen) {
              session.conn = null;
              registrationFailed("CONNECTION_LOST", err, registrationGen);
            }
            // If the hub restarted and cleared its in-memory peer table, re-register once and retry.
            const peerOps = new Set(["postbox_send", "postbox_ask", "postbox_reply", "postbox_watch"]);
            if (err?.status === 403 && autoRegister && !session.deduplicated && !isClosed() && peerOps.has(toolName)) {
              // A heartbeat may already have re-registered this connection. Reuse that attempt.
              moveRegistration({ type: "FORGOTTEN", registrationGen });
              const registration = ensureRegistered(conn);
              const ms = (validated.deadline ?? Infinity) - Date.now();
              const deadline = ms <= MAX_TIMER_MS ? AbortSignal.timeout(Math.max(0, ms)) : null;
              const signal = deadline ? AbortSignal.any([validated.signal, deadline]) : validated.signal;
              try {
                await untilAborted(registration, signal);
              } catch (failure) {
                if (!deadline?.aborted) throw failure;
                // Reuse the normal timeout result without another HTTP attempt.
                validated = { ...validated, deadline: 0 };
              }
              request?.signal.throwIfAborted();
              const retryResult = await executeTool(toolName, validated, conn, session, effectiveCwd());
              return request?.signal.aborted ? null : ok(retryResult);
            }
            throw err;
          }
        } catch (err) {
          return request?.signal.aborted ? null : ok(toolError(err));
        } finally {
          if (request) waits.delete(msg.id);
        }
      }

      default:
        return fail(-32601, `Method not found: ${msg.method}`);
    }
  }

  handleMessage.cancelWaits = cancelWaits;
  handleMessage.shutdown = shutdown;
  handleMessage.getSession = () => ({
    peer: session.peer,
    displayName: session.displayName,
    model: session.model,
    harness: session.harness,
    deduplicated: session.deduplicated,
    parentPeer: session.parentPeer,
    parentHarness: session.parentHarness,
    handle: session.handle,
    registered: isOnline(),
    registration: session.registration.phase,
  });
  return handleMessage;
}

// Node can defer the abort error of a queued request until a socket is free.
// A cancelled caller must also be able to leave a shared registration running.
function untilAborted(work, signal) {
  if (!signal) return work;
  return new Promise((resolve, reject) => {
    const stop = () => reject(signal.reason);
    const done = callback => value => {
      signal.removeEventListener("abort", stop);
      callback(value);
    };
    work.then(done(resolve), done(reject));
    if (signal.aborted) stop();
    else signal.addEventListener("abort", stop, { once: true });
  });
}

function startStdioServer() {
  let buffer = "";
  let inFlight = 0;
  let stdinEnded = false;
  let shuttingDown = false;
  let nextServerReqId = 1;
  const pendingClientRequests = new Map();

  const writeResponse = (resp) => {
    if (resp !== null && resp !== undefined) {
      process.stdout.write(`${JSON.stringify(resp)}\n`);
    }
  };

  const requestClient = (method, params = {}, timeoutMs = 3_000) =>
    new Promise((resolve, reject) => {
      if (shuttingDown || stdinEnded) {
        reject(new Error("stdio server is shutting down"));
        return;
      }
      const id = `postbox-srv-${nextServerReqId++}`;
      const timer = setTimeout(() => {
        pendingClientRequests.delete(id);
        reject(new Error(`client request ${method} timed out`));
      }, timeoutMs);
      if (typeof timer.unref === "function") {
        timer.unref();
      }
      pendingClientRequests.set(id, { resolve, reject, timer });
      writeResponse({ jsonrpc: "2.0", id, method, params });
    });

  const handle = createMcpRequestHandler({ requestClient });

  const maybeExit = () => {
    if (stdinEnded && inFlight === 0 && !shuttingDown) {
      shuttingDown = true;
      for (const pending of pendingClientRequests.values()) {
        clearTimeout(pending.timer);
        pending.reject(new Error("stdio server shutting down"));
      }
      pendingClientRequests.clear();
      void handle.shutdown().finally(() => {
        process.exit(0);
      });
    }
  };

  for (const sig of ["SIGTERM", "SIGINT"]) {
    process.on(sig, () => {
      if (shuttingDown) return;
      shuttingDown = true;
      for (const pending of pendingClientRequests.values()) {
        clearTimeout(pending.timer);
        pending.reject(new Error("stdio server shutting down"));
      }
      pendingClientRequests.clear();
      void handle.shutdown().finally(() => {
        process.exit(0);
      });
    });
  }

  const processLine = async (line) => {
    inFlight += 1;
    try {
      let parsed;
      try {
        parsed = JSON.parse(line);
      } catch {
        writeResponse({
          jsonrpc: "2.0",
          id: null,
          error: { code: -32700, message: "Parse error: invalid JSON" },
        });
        return;
      }
      if (
        parsed &&
        typeof parsed === "object" &&
        typeof parsed.method !== "string" &&
        parsed.id !== undefined &&
        pendingClientRequests.has(parsed.id)
      ) {
        const pending = pendingClientRequests.get(parsed.id);
        pendingClientRequests.delete(parsed.id);
        clearTimeout(pending.timer);
        if (parsed.error) {
          pending.reject(new Error(parsed.error.message || "client JSON-RPC error"));
        } else {
          pending.resolve(parsed.result);
        }
        return;
      }
      try {
        const resp = await handle(parsed);
        writeResponse(resp);
      } catch (err) {
        writeResponse({
          jsonrpc: "2.0",
          id: parsed?.id ?? null,
          error: {
            code: -32603,
            message: err instanceof Error ? err.message : "Internal MCP error",
          },
        });
      }
    } finally {
      inFlight -= 1;
      maybeExit();
    }
  };

  process.stdin.setEncoding("utf8");
  process.stdin.on("data", (chunk) => {
    buffer += chunk;
    let nl = buffer.indexOf("\n");
    while (nl !== -1) {
      const line = buffer.slice(0, nl).trim();
      buffer = buffer.slice(nl + 1);
      if (line.length > 0) {
        void processLine(line);
      }
      nl = buffer.indexOf("\n");
    }
  });

  process.stdin.on("end", () => {
    stdinEnded = true;
    const trailing = buffer.trim();
    if (trailing.length > 0) {
      void processLine(trailing);
    }
    handle.cancelWaits();
    maybeExit();
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  startStdioServer();
}
