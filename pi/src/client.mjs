import crypto from "node:crypto";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import http from "node:http";
import https from "node:https";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import zlib from "node:zlib";
import { setTimeout as delay } from "node:timers/promises";

import { isDeliveryId, validDeliveryIds, validPickup } from "./forum.mjs";
import { publishPaths } from "./publish_files.mjs";
import { initialReplay, readReplayPage, transitionReplay } from "./replay.mjs";

import {
  DEFAULT_BACKOFF,
  computeBackoffDelay,
  createConnectionState,
  matchesSelfIdentity,
  normalizeSelfSet,
  transition,
} from "./connection.mjs";

const DEFAULT_BASE_URL = "http://127.0.0.1:7740";
const DEFAULT_REQUEST_TIMEOUT_MS = 10_000;
/** This client confirms each pickup, and it takes the posts of people and of agents. */
const FORUM_LISTENER = Object.freeze({ forum_listening: true, forum_receipts: true, agent_wakes: true });
const KEEP_ALIVE_TIMEOUT_MS = 45_000;
const MAX_IDLE_UNIX_SOCKETS = 4;
const VALID_CLIENT_TRANSPORTS = new Set(["auto", "unix", "http"]);
const REUSED_SOCKET_RESET_CODES = new Set(["ECONNRESET", "EPIPE", "ERR_SOCKET_CLOSED"]);
const MAX_DISPLAY_NAME_LEN = 36;
const MAX_MODEL_LEN = 128;
const MAX_HARNESS_LEN = 32;
const MAX_JSON_RESPONSE_BYTES = 16 * 1024 * 1024;

function isGzipResponse(res, method) {
  if (method === "HEAD") return false;
  const status = res.statusCode ?? 0;
  if (status === 204 || status === 304) return false;
  if (res.headers?.["content-length"] === "0") return false;
  const raw = res.headers?.["content-encoding"];
  const text = Array.isArray(raw) ? raw.join(",") : raw;
  if (typeof text !== "string") return false;
  const tokens = text
    .split(",")
    .map((part) => part.trim().toLowerCase())
    .filter(Boolean);
  return tokens.length === 1 && (tokens[0] === "gzip" || tokens[0] === "x-gzip");
}

function readHttpResponseText(res, { method, routePath, onComplete, onError }) {
  const gzip = isGzipResponse(res, method);
  let gunzip = null;
  let ended = false;
  let failed = false;
  let totalBytes = 0;
  const chunks = [];
  const fail = (err) => {
    if (failed || ended) return;
    failed = true;
    if (gunzip) {
      gunzip.destroy();
      gunzip = null;
    }
    res.destroy();
    onError(err);
  };
  const finish = () => {
    if (failed || ended) return;
    ended = true;
    onComplete(Buffer.concat(chunks, totalBytes).toString("utf8"));
  };
  const onDecodedChunk = (chunk) => {
    if (failed || ended) return;
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    totalBytes += buf.length;
    if (totalBytes > MAX_JSON_RESPONSE_BYTES) {
      fail(new Error(`HTTP ${method} ${routePath} response exceeded ${MAX_JSON_RESPONSE_BYTES} byte limit`));
      return;
    }
    chunks.push(buf);
  };
  res.on("error", fail);
  res.on("close", () => {
    if (!failed && !ended && !res.complete) {
      fail(new Error(`HTTP ${method} ${routePath} response stream closed prematurely`));
    }
  });
  res.on("data", (chunk) => {
    if (failed || ended) return;
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    if (buf.length === 0) return;
    if (gzip) {
      if (!gunzip) {
        gunzip = zlib.createGunzip();
        gunzip.on("error", fail);
        gunzip.on("data", onDecodedChunk);
        gunzip.on("end", finish);
      }
      if (!gunzip.write(buf)) {
        res.pause();
        gunzip.once("drain", () => {
          if (!failed && !ended) res.resume();
        });
      }
    } else {
      onDecodedChunk(buf);
    }
  });
  res.on("end", () => {
    if (failed || ended) return;
    if (gunzip) {
      gunzip.end();
    } else {
      finish();
    }
  });
}

// Warm keep-alive agents (> 20s heartbeat, below reverse-proxy idle timeout)
// so consecutive tool calls and heartbeats avoid cold TCP/TLS handshakes.
const sharedHttpAgent = new http.Agent({
  keepAlive: true,
  keepAliveMsecs: 15_000,
  timeout: KEEP_ALIVE_TIMEOUT_MS,
  maxSockets: 16,
  maxFreeSockets: 4,
});
const sharedHttpsAgent = new https.Agent({
  keepAlive: true,
  keepAliveMsecs: 15_000,
  timeout: KEEP_ALIVE_TIMEOUT_MS,
  maxSockets: 16,
  maxFreeSockets: 4,
});

export class PostboxRpcError extends Error {
  /**
   * @param {string} code
   * @param {string} message
   * @param {string[] | null} [cycle]
   */
  constructor(code, message, cycle = null) {
    super(`Postbox RPC error (${code}): ${message}`);
    this.name = "PostboxRpcError";
    this.code = code;
    this.cycle = Array.isArray(cycle) ? cycle : null;
  }
}

/**
 * Return true when two server URLs refer to the same origin and path after
 * scheme, host, default-port, and trailing-slash normalization.
 * @param {unknown} a
 * @param {unknown} b
 */
export function serversMatch(a, b) {
  if (typeof a !== "string" || typeof b !== "string") return false;
  const norm = (raw) => {
    try {
      const parsed = new URL(raw.trim());
      if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;
      const port = parsed.port || (parsed.protocol === "https:" ? "443" : "80");
      const pathname = parsed.pathname.replace(/\/+$/, "");
      return `${parsed.protocol}//${parsed.hostname.toLowerCase()}:${port}${pathname}`;
    } catch {
      return null;
    }
  };
  const na = norm(a);
  const nb = norm(b);
  if (na !== null && nb !== null) return na === nb;
  return a.trim().replace(/\/+$/, "") === b.trim().replace(/\/+$/, "");
}

/**
 * Return true when `baseUrl` points to a non-loopback or HTTPS remote Postbox hub.
 * @param {string} baseUrl
 */
export function isRemoteBaseUrl(baseUrl) {
  try {
    const parsed = new URL(baseUrl);
    if (parsed.protocol === "https:") {
      return true;
    }
    const host = parsed.hostname.toLowerCase();
    return host !== "127.0.0.1" && host !== "localhost" && host !== "::1" && host !== "[::1]";
  } catch {
    return false;
  }
}

function normalizeClientTransport(raw) {
  if (typeof raw === "string") {
    const lower = raw.trim().toLowerCase();
    if (VALID_CLIENT_TRANSPORTS.has(lower)) {
      return lower;
    }
  }
  return "auto";
}

export class PostboxHttpError extends Error {
  /**
   * @param {number} status
   * @param {string} body
   */
  constructor(status, body) {
    super(`Postbox HTTP ${status}: ${body}`);
    this.name = "PostboxHttpError";
    this.status = status;
    this.body = body;
  }
}

/**
 * Resolve the default local Unix domain socket path matching `postbox-cli`.
 * @param {{ env?: NodeJS.ProcessEnv, homedir?: string }} [opts]
 */
export function defaultSocketPath(opts = {}) {
  const env = opts.env ?? process.env;
  const home = opts.homedir ?? os.homedir();
  if (typeof env.POSTBOX_SOCKET === "string" && env.POSTBOX_SOCKET.trim().length > 0) {
    return env.POSTBOX_SOCKET.trim();
  }
  if (typeof env.XDG_DATA_HOME === "string" && env.XDG_DATA_HOME.trim().length > 0) {
    return path.join(env.XDG_DATA_HOME.trim(), "postbox", "local.sock");
  }
  return path.join(home, ".local", "share", "postbox", "local.sock");
}

/**
 * Return ordered candidate paths for saved Postbox credentials:
 * 1. `$XDG_DATA_HOME/postbox/credentials.json`
 * 2. `~/.local/share/postbox/credentials.json`
 * 3. `~/.config/postbox/credentials.json`
 *
 * @param {{ env?: NodeJS.ProcessEnv, homedir?: string }} [opts]
 */
export function credentialSearchPaths(opts = {}) {
  const env = opts.env ?? process.env;
  const home = opts.homedir ?? os.homedir();
  const candidates = [];
  if (typeof env.XDG_DATA_HOME === "string" && env.XDG_DATA_HOME.trim().length > 0) {
    candidates.push(path.join(env.XDG_DATA_HOME.trim(), "postbox", "credentials.json"));
  }
  candidates.push(path.join(home, ".local", "share", "postbox", "credentials.json"));
  candidates.push(path.join(home, ".config", "postbox", "credentials.json"));

  const unique = [];
  const seen = new Set();
  for (const candidate of candidates) {
    const normalized = path.resolve(candidate);
    if (!seen.has(normalized)) {
      seen.add(normalized);
      unique.push(candidate);
    }
  }
  return unique;
}

function nonEmptyTrimmed(val) {
  return typeof val === "string" && val.trim().length > 0 ? val.trim() : null;
}

function emitWarning(onWarning, message) {
  if (typeof onWarning === "function") {
    onWarning(message);
  } else {
    console.warn(`[postbox] ${message}`);
  }
}

const MAX_CREDENTIALS_FILE_BYTES = 64 * 1024;

function currentUnixUid() {
  if (typeof process.geteuid === "function") return process.geteuid();
  if (typeof process.getuid === "function") return process.getuid();
  return null;
}

function readFdBoundedUtf8(fd, filePath, maxBytes) {
  const chunks = [];
  let total = 0;
  const buf = Buffer.allocUnsafe(8192);
  while (true) {
    const n = fs.readSync(fd, buf, 0, buf.length, null);
    if (n === 0) break;
    total += n;
    if (total > maxBytes) {
      throw new Error(
        `Refusing oversized credentials file ${filePath} (exceeds ${maxBytes} bytes).`,
      );
    }
    chunks.push(Buffer.from(buf.subarray(0, n)));
  }
  return Buffer.concat(chunks, total).toString("utf8");
}

function readPrivateCredentialsFile(filePath, onWarning) {
  if (process.platform === "win32") {
    let stat;
    try {
      stat = fs.lstatSync(filePath);
    } catch (err) {
      if (err && typeof err === "object" && err.code === "ENOENT") {
        return null;
      }
      emitWarning(onWarning, `Could not stat credentials file ${filePath}: ${err.message}`);
      return null;
    }
    if (stat.isSymbolicLink()) {
      throw new Error(
        `Refusing symlink credentials file ${filePath}. Replace it with a regular 0600 file.`,
      );
    }
    if (!stat.isFile()) {
      throw new Error(`Refusing non-regular credentials file ${filePath}.`);
    }
    if (stat.size > MAX_CREDENTIALS_FILE_BYTES) {
      throw new Error(
        `Refusing oversized credentials file ${filePath} (${stat.size} bytes; max ${MAX_CREDENTIALS_FILE_BYTES} bytes).`,
      );
    }
    let fd;
    try {
      fd = fs.openSync(filePath, "r");
    } catch (err) {
      emitWarning(onWarning, `Could not read credentials file ${filePath}: ${err.message}`);
      return null;
    }
    try {
      return readFdBoundedUtf8(fd, filePath, MAX_CREDENTIALS_FILE_BYTES);
    } finally {
      fs.closeSync(fd);
    }
  }

  const openFlags =
    fs.constants.O_RDONLY |
    (fs.constants.O_NOFOLLOW ?? 0) |
    (fs.constants.O_NONBLOCK ?? 0) |
    (fs.constants.O_CLOEXEC ?? 0);

  let fd;
  try {
    fd = fs.openSync(filePath, openFlags);
  } catch (err) {
    if (err && typeof err === "object") {
      if (err.code === "ENOENT") {
        return null;
      }
      if (err.code === "ELOOP" || err.code === "EMLINK") {
        throw new Error(
          `Refusing symlink credentials file ${filePath}. Replace it with a regular 0600 file.`,
        );
      }
      if (err.code === "ENXIO") {
        throw new Error(`Refusing non-regular credentials file ${filePath}.`);
      }
    }
    emitWarning(onWarning, `Could not open credentials file ${filePath}: ${err.message}`);
    return null;
  }

  try {
    const stat = fs.fstatSync(fd);
    if (!stat.isFile()) {
      throw new Error(`Refusing non-regular credentials file ${filePath}.`);
    }
    const expectedUid = currentUnixUid();
    if (expectedUid !== null && stat.uid !== expectedUid) {
      throw new Error(
        `Refusing credentials file ${filePath} owned by uid ${stat.uid} (expected uid ${expectedUid}).`,
      );
    }
    if ((stat.mode & 0o077) !== 0) {
      const octal = (stat.mode & 0o777).toString(8).padStart(4, "0");
      throw new Error(
        `Refusing credentials file ${filePath} with permissions ${octal} (looser than 0600). Run: chmod 600 "${filePath}"`,
      );
    }
    if (stat.size > MAX_CREDENTIALS_FILE_BYTES) {
      throw new Error(
        `Refusing oversized credentials file ${filePath} (${stat.size} bytes; max ${MAX_CREDENTIALS_FILE_BYTES} bytes).`,
      );
    }
    return readFdBoundedUtf8(fd, filePath, MAX_CREDENTIALS_FILE_BYTES);
  } finally {
    fs.closeSync(fd);
  }
}

/**
 * Load saved `{ server, token }` credentials from the first valid Postbox credentials file.
 * On Unix, opens with `O_NOFOLLOW | O_NONBLOCK`, checks regular-file type, owner UID, and
 * rejects any group/world permission bits (`mode & 0o077 !== 0`) with an actionable error.
 * Warns (without crashing or logging secrets) if a candidate file cannot be parsed as a JSON object.
 *
 * @param {{ env?: NodeJS.ProcessEnv, homedir?: string, credentialsPath?: string | null, onWarning?: (msg: string) => void }} [opts]
 */
export function loadSavedCredentials(opts = {}) {
  const candidates =
    typeof opts.credentialsPath === "string" && opts.credentialsPath.trim().length > 0
      ? [opts.credentialsPath.trim()]
      : credentialSearchPaths({ env: opts.env, homedir: opts.homedir });

  for (const filePath of candidates) {
    const raw = readPrivateCredentialsFile(filePath, opts.onWarning);
    if (raw === null) {
      continue;
    }

    let parsed;
    try {
      parsed = JSON.parse(raw);
    } catch {
      emitWarning(opts.onWarning, `Ignoring invalid JSON in credentials file ${filePath}`);
      continue;
    }

    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      emitWarning(opts.onWarning, `Ignoring non-object credentials file ${filePath}`);
      continue;
    }

    const server = nonEmptyTrimmed(parsed.server)?.replace(/\/+$/, "") ?? null;
    const token = nonEmptyTrimmed(parsed.token);
    const scope = nonEmptyTrimmed(parsed.scope);
    if (!server && !token) {
      emitWarning(opts.onWarning, `Ignoring credentials file ${filePath} with no server or token`);
      continue;
    }

    return Object.freeze({
      server,
      token,
      scope,
      path: filePath,
    });
  }

  return null;
}

/**
 * Resolve Postbox client configuration in priority order:
 * 1. Explicit options (`options.baseUrl`, `options.token`)
 * 2. Environment variables (`POSTBOX_URL` -> `POSTBOX_SERVER`, `POSTBOX_TOKEN`)
 * 3. Saved credentials file (`credentials.json`)
 * 4. Local Unix socket (`local.sock`) + `http://127.0.0.1:7740`
 *
 * @param {{ socketPath?: string | null, baseUrl?: string, token?: string | null, principal?: string, transport?: "auto" | "unix" | "http", credentialsPath?: string | null, env?: NodeJS.ProcessEnv, homedir?: string, onWarning?: (msg: string) => void }} [options]
 * @param {{ env?: NodeJS.ProcessEnv, homedir?: string, onWarning?: (msg: string) => void }} [runtime]
 */
function sanitizePeerSegment(raw, maxLen = 28, fallback = "agent") {
  const cleaned = String(raw || "")
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, "-")
    .replace(/^[-._]+|[-._]+$/g, "")
    .slice(0, maxLen);
  return cleaned || fallback;
}

/**
 * Sanitize a candidate session display name to a readable lowercase ASCII slug (`1..=36` chars).
 * Rejects empty, generic (`.`, `..`, `~`), and punctuation-only names. A reserved word such as
 * `owner` stays: it is a live label only. The hub never makes it a handle, and renderers show it
 * with the handle (see peer_names.mjs).
 * @param {unknown} raw
 */
export function sanitizeDisplayName(raw) {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!trimmed || trimmed === "." || trimmed === ".." || trimmed === "~") {
    return null;
  }
  const slug = trimmed
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, "-")
    .replace(/-+/g, "-")
    .replace(/^[-._]+|[-._]+$/g, "")
    .slice(0, MAX_DISPLAY_NAME_LEN)
    .replace(/[-._]+$/g, "");
  if (slug.length === 0 || !/[a-z0-9]/.test(slug)) {
    return null;
  }
  return slug;
}

/**
 * Sanitize a model identifier string: strip control characters, trim whitespace, max 128 chars.
 * @param {unknown} raw
 */
export function sanitizeModelName(raw) {
  if (typeof raw !== "string") return null;
  const cleaned = raw.replace(/[\u0000-\u001f\u007f-\u009f]+/g, "").trim();
  if (cleaned.length === 0) return null;
  const bounded = cleaned.slice(0, MAX_MODEL_LEN).trimEnd();
  return bounded.length > 0 ? bounded : null;
}

/**
 * Sanitize a harness name into a lowercase slug (e.g. `pi`, `claude-code`, `antigravity`, `codex`), max 32 chars.
 * @param {unknown} raw
 */
export function sanitizeHarnessName(raw) {
  if (typeof raw !== "string") return null;
  const cleaned = raw
    .replace(/[\u0000-\u001f\u007f-\u009f]+/g, "")
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, "-")
    .replace(/-+/g, "-")
    .replace(/^[-_]+|[-_]+$/g, "")
    .slice(0, MAX_HARNESS_LEN)
    .replace(/[-_]+$/g, "");
  if (cleaned.length === 0 || !/[a-z0-9]/.test(cleaned)) {
    return null;
  }
  return cleaned;
}

/**
 * Extract a normalized model string (`provider/id` or `id`) from a Pi context, model object, or string.
 * @param {unknown} source
 */
export function extractModelName(source) {
  if (source === null || source === undefined) return null;
  if (typeof source === "string") {
    return sanitizeModelName(source);
  }
  if (typeof source !== "object") return null;
  const obj = /** @type {Record<string, unknown>} */ (source);
  if ("model" in obj && obj.model !== undefined && !("id" in obj)) {
    return extractModelName(obj.model);
  }
  const id = nonEmptyTrimmed(obj.id) ?? nonEmptyTrimmed(obj.name);
  if (!id) return null;
  if (id.includes("/")) {
    return sanitizeModelName(id);
  }
  const provider = nonEmptyTrimmed(obj.provider);
  if (provider && !id.toLowerCase().startsWith(`${provider.toLowerCase()}/`)) {
    return sanitizeModelName(`${provider}/${id}`);
  }
  return sanitizeModelName(id);
}

/**
 * Derive a human-readable session display name in priority order:
 * 1. `env.POSTBOX_NAME`
 * 2. `sessionName` (Pi `ctx.sessionManager?.getSessionName?.()`)
 * 3. `rexLabel` (the Rex tab name, read by rex_label.mjs)
 * 4. `env.HERDR_TAB_NAME` / `env.HERDR_SESSION_NAME`
 * 5. Worktree / project folder basename (`path.basename(cwd)` when `cwd !== homedir`)
 * 6. `null` (server derives from peer address)
 *
 * @param {{ sessionName?: string | null, rexLabel?: string | null, cwd?: string | null, env?: NodeJS.ProcessEnv, homedir?: string }} [opts]
 */
export function deriveSessionDisplayName({
  sessionName = null,
  rexLabel = null,
  cwd = undefined,
  env = process.env,
  homedir = os.homedir(),
} = {}) {
  const safeEnv = env ?? {};
  const candidates = [
    safeEnv.POSTBOX_NAME,
    sessionName,
    rexLabel,
    safeEnv.HERDR_TAB_NAME,
    safeEnv.HERDR_SESSION_NAME,
  ];
  for (const candidate of candidates) {
    const clean = sanitizeDisplayName(candidate);
    if (clean) return clean;
  }

  const rawCwd = cwd === undefined ? process.cwd() : nonEmptyTrimmed(cwd);
  if (rawCwd && rawCwd !== "." && rawCwd !== ".." && rawCwd !== "~") {
    const normalizedHome = nonEmptyTrimmed(homedir) ? path.resolve(homedir) : null;
    const resolvedCwd = path.resolve(rawCwd);
    if (!normalizedHome || resolvedCwd !== normalizedHome) {
      const baseSlug = sanitizeDisplayName(path.basename(resolvedCwd));
      const homeBaseSlug = normalizedHome ? sanitizeDisplayName(path.basename(normalizedHome)) : null;
      if (baseSlug && baseSlug !== homeBaseSlug) {
        return baseSlug;
      }
    }
  }

  return null;
}

/**
 * Derive a deterministic-where-possible, collision-free per-session peer address (`name@host`)
 * so concurrent agent sessions sharing one machine token each get a distinct server handle,
 * independent thread leases, and isolated peer inboxes without manual env vars.
 *
 * @param {{ env?: NodeJS.ProcessEnv, cwd?: string, hostname?: string, prefix?: string, randomHex?: string }} [opts]
 */
export function deriveSessionPeerAddress(opts = {}) {
  const env = opts.env ?? process.env;
  const hostSlug = sanitizePeerSegment(opts.hostname ?? os.hostname(), 24, "local");
  const explicit =
    nonEmptyTrimmed(env.POSTBOX_PEER) ??
    nonEmptyTrimmed(env.POSTBOX_PEER_NAME) ??
    nonEmptyTrimmed(env.POSTBOX_PRINCIPAL);
  if (explicit) {
    if (explicit.includes("@")) {
      const [n, m] = explicit.split("@", 2);
      return `${sanitizePeerSegment(n, 48, "agent")}@${sanitizePeerSegment(m, 32, hostSlug)}`;
    }
    return `${sanitizePeerSegment(explicit, 48, "agent")}@${hostSlug}`;
  }

  const cwd = nonEmptyTrimmed(opts.cwd) ?? process.cwd();
  const dirSlug = sanitizePeerSegment(path.basename(cwd), 20, "session");
  const pane = nonEmptyTrimmed(env.HERDR_PANE_ID);
  const rand = sanitizePeerSegment(opts.randomHex ?? crypto.randomBytes(2).toString("hex"), 6, "0000");
  // Always include a per-process random suffix so two sessions or subagents sharing
  // the same Herdr pane and cwd never collide on peer identity or thread leases.
  const suffix = pane ? `${sanitizePeerSegment(pane, 12, "p0")}-${rand}` : rand;
  const prefix = nonEmptyTrimmed(opts.prefix);
  const namePart = prefix
    ? `${sanitizePeerSegment(prefix, 10, "pi")}-${dirSlug}-${suffix}`
    : `${dirSlug}-${suffix}`;
  return `${namePart.slice(0, 56)}@${hostSlug}`;
}

export function resolveClientConfig(options = {}, runtime = {}) {
  const env = options.env ?? runtime.env ?? process.env;
  const homedir = options.homedir ?? runtime.homedir ?? os.homedir();
  const onWarning = options.onWarning ?? runtime.onWarning;

  const optBaseUrl = nonEmptyTrimmed(options.baseUrl);
  const envBaseUrl = nonEmptyTrimmed(env.POSTBOX_URL) ?? nonEmptyTrimmed(env.POSTBOX_SERVER);

  const explicitServer = optBaseUrl ?? envBaseUrl ?? null;

  const hasExplicitToken = options.token !== undefined;
  const optToken = options.token === null ? null : nonEmptyTrimmed(options.token);
  const envToken = nonEmptyTrimmed(env.POSTBOX_TOKEN);

  const needsCreds = !explicitServer || (!hasExplicitToken && !envToken);
  const saved =
    needsCreds && options.credentialsPath !== null
      ? loadSavedCredentials({
          env,
          homedir,
          credentialsPath: options.credentialsPath ?? null,
          onWarning,
        })
      : null;

  const baseUrl = (explicitServer ?? saved?.server ?? DEFAULT_BASE_URL).replace(/\/+$/, "");
  const savedTokenMatches =
    Boolean(saved?.token) && Boolean(saved?.server) && serversMatch(saved.server, baseUrl);
  const token = hasExplicitToken ? optToken : (envToken ?? (savedTokenMatches ? saved.token : null));
  const usedSavedCredentials =
    (!explicitServer && Boolean(saved?.server)) || (!hasExplicitToken && !envToken && savedTokenMatches);
  const socketPath =
    options.socketPath === null
      ? null
      : (nonEmptyTrimmed(options.socketPath) ?? defaultSocketPath({ env, homedir }));
  const explicitPrincipal =
    nonEmptyTrimmed(options.principal) ??
    nonEmptyTrimmed(env.POSTBOX_PRINCIPAL) ??
    nonEmptyTrimmed(env.POSTBOX_PEER) ??
    nonEmptyTrimmed(env.POSTBOX_PEER_NAME);
  const explicitPeer = Boolean(nonEmptyTrimmed(options.peer) ?? explicitPrincipal);
  const principal =
    explicitPrincipal ??
    deriveSessionPeerAddress({
      env,
      cwd: options.cwd,
      hostname: options.hostname,
      prefix: "pi",
    });
  const peer = nonEmptyTrimmed(options.peer) ?? principal;
  const displayName =
    options.displayName === null
      ? null
      : (sanitizeDisplayName(options.displayName) ??
        deriveSessionDisplayName({
          sessionName: options.sessionName,
          cwd: options.cwd,
          env,
          homedir,
        }));
  const transport = normalizeClientTransport(options.transport ?? env.POSTBOX_TRANSPORT);
  const model =
    options.model === null
      ? null
      : (extractModelName(options.model) ?? sanitizeModelName(env.POSTBOX_MODEL));
  const harness =
    options.harness === null
      ? null
      : (sanitizeHarnessName(options.harness) ?? sanitizeHarnessName(env.POSTBOX_HARNESS) ?? "pi");

  return Object.freeze({
    baseUrl,
    token,
    socketPath,
    principal,
    peer,
    explicitPeer,
    displayName,
    model,
    harness,
    transport,
    credentialsPath: usedSavedCredentials ? (saved?.path ?? null) : null,
  });
}

/**
 * Encode a thread target into the exact Rust serde wire format (`"any"` or `{ agent }`).
 * @param {string | { agent: string } | undefined | null} target
 */
export function encodeTarget(target) {
  if (target === undefined || target === null || target === "any") {
    return "any";
  }
  if (typeof target === "string") {
    const trimmed = target.trim();
    if (trimmed.length === 0) {
      throw new Error("target must not be empty");
    }
    return trimmed === "any" ? "any" : { agent: trimmed };
  }
  if (typeof target === "object" && typeof target.agent === "string" && target.agent.trim().length > 0) {
    return { agent: target.agent.trim() };
  }
  throw new Error("target must be \"any\", a non-empty agent string, or { agent: string }");
}

function parseSseBlock(block) {
  const lines = block.split(/\r?\n/);
  let id = null;
  let eventName = "message";
  const dataLines = [];

  for (const line of lines) {
    if (line.length === 0 || line.startsWith(":")) {
      continue;
    }
    const colon = line.indexOf(":");
    const field = colon === -1 ? line : line.slice(0, colon);
    let value = colon === -1 ? "" : line.slice(colon + 1);
    if (value.startsWith(" ")) {
      value = value.slice(1);
    }
    if (field === "id") {
      id = value;
    } else if (field === "event") {
      eventName = value;
    } else if (field === "data") {
      dataLines.push(value);
    }
  }

  if (dataLines.length === 0 && id === null) {
    return null;
  }
  const rawData = dataLines.join("\n");
  let payload;
  try {
    payload = rawData.length > 0 ? JSON.parse(rawData) : {};
  } catch {
    payload = { raw: rawData };
  }
  if (payload && typeof payload === "object" && !("kind" in payload)) {
    payload = { ...payload, kind: eventName };
  }
  return { id, eventName, payload };
}

/**
 * Normalize a subscription target into a closed discriminated union:
 * See SubscriptionTarget in client.d.ts. Preserve the distinction between
 * explicit reply watches and the automatic inbox and human waits on restart.
 *
 * @param {Record<string, unknown> | null | undefined} raw
 */
export function normalizeSubscriptionTarget(raw) {
  if (!raw || typeof raw !== "object") {
    return Object.freeze({ kind: "all" });
  }
  if (raw.kind === "all") {
    return Object.freeze({ kind: "all" });
  }
  if (raw.kind === "human_thread") {
    const thread_id = nonEmptyTrimmed(raw.thread_id);
    if (!thread_id) throw new Error("incomplete subscription target: a human reply wait requires a thread_id");
    return Object.freeze({ kind: "human_thread", thread_id, ...(raw.words_only === true && { words_only: true }) });
  }
  if (raw.kind === "thread" && typeof raw.thread_id === "string" && raw.thread_id.trim()) {
    return Object.freeze({ kind: "thread", thread_id: raw.thread_id.trim(), ...(raw.posts_only === true && { posts_only: true }) });
  }
  if (raw.kind === "artifact" && typeof raw.artifact_id === "string" && raw.artifact_id.trim()) {
    const thread_id = nonEmptyTrimmed(raw.thread_id);
    return Object.freeze({
      kind: "artifact", artifact_id: raw.artifact_id.trim(),
      ...(Number.isSafeInteger(raw.artifact_rev) && raw.artifact_rev > 0 && { artifact_rev: raw.artifact_rev }),
      ...(thread_id && { thread_id }),
    });
  }
  if (raw.kind === "ask" && typeof raw.ask_id === "string" && raw.ask_id.trim()) {
    return Object.freeze({ kind: "ask", ask_id: raw.ask_id.trim() });
  }
  if (raw.kind === "peer" && typeof raw.peer === "string" && raw.peer.trim()) {
    const wake_agent = nonEmptyTrimmed(raw.wake_agent);
    return Object.freeze({
      kind: "peer", peer: raw.peer.trim(), ...(wake_agent && { wake_agent }),
      ...(raw.forum_listening === true && { forum_listening: true }),
    });
  }

  const threadId = raw.threadId ?? raw.thread_id;
  const artifactId = raw.artifactId ?? raw.artifact_id;
  const askId = raw.askId ?? raw.ask_id;
  const peer = raw.peer;
  const candidates = [];
  if (typeof threadId === "string" && threadId.trim()) {
    candidates.push(Object.freeze({ kind: "thread", thread_id: threadId.trim() }));
  }
  if (typeof artifactId === "string" && artifactId.trim()) {
    candidates.push(Object.freeze({ kind: "artifact", artifact_id: artifactId.trim() }));
  }
  if (typeof askId === "string" && askId.trim()) {
    candidates.push(Object.freeze({ kind: "ask", ask_id: askId.trim() }));
  }
  if (typeof peer === "string" && peer.trim()) {
    candidates.push(Object.freeze({ kind: "peer", peer: peer.trim() }));
  }
  if (candidates.length > 1) {
    throw new Error("specify at most one subscription target: thread_id, artifact_id, ask_id, or peer");
  }
  // A kind without its id must not widen to a watch on everything.
  if (!candidates.length && raw.kind != null) throw new Error(`incomplete subscription target: ${raw.kind}`);
  return candidates[0] ?? Object.freeze({ kind: "all" });
}

/**
 * Pure closed-state transition function for a reactive reply subscription.
 * States: Active { lastSeq } | Delivered { seq } | Cancelled.
 *
 * @param {{ phase: "Active", lastSeq: number | null } | { phase: "Delivered", seq: number } | { phase: "Cancelled" }} state
 * @param {{ type: "MATCH", seq: number } | { type: "CURSOR_RESET", headSeq: number } | { type: "CANCEL" }} event
 * @param {boolean} [once]
 */
export function transitionReplySubscription(state, event, once = true) {
  if (!state || typeof state !== "object" || !event || typeof event !== "object") {
    return { state, emit: false };
  }
  if (state.phase !== "Active") {
    return { state, emit: false };
  }
  if (event.type === "CANCEL") {
    return { state: Object.freeze({ phase: "Cancelled" }), emit: false };
  }
  if (event.type === "CURSOR_RESET") {
    const headSeq =
      typeof event.headSeq === "number" && Number.isInteger(event.headSeq) && event.headSeq >= 0
        ? event.headSeq
        : null;
    if (headSeq === null) {
      return { state, emit: false };
    }
    if (state.lastSeq !== null && state.lastSeq > headSeq) {
      return { state: Object.freeze({ phase: "Active", lastSeq: headSeq }), emit: false };
    }
    return { state, emit: false };
  }
  if (event.type === "MATCH") {
    const seq = typeof event.seq === "number" ? event.seq : 0;
    if (state.lastSeq !== null && seq > 0 && seq <= state.lastSeq) {
      return { state, emit: false };
    }
    const nextState = once
      ? Object.freeze({ phase: "Delivered", seq })
      : Object.freeze({ phase: "Active", lastSeq: seq > 0 ? seq : state.lastSeq });
    return { state: nextState, emit: true };
  }
  return { state, emit: false };
}

const REPLY_EVENT_KINDS = new Set([
  "form_answered",
  "thread_reply",
  "ask_replied",
  "ask_failed",
  "artifact_reviewed",
  "peer_message",
]);

// Match the hub's two validated identifier segments. A handle is not a wire address.
export function isWirePeer(value) {
  return typeof value === "string" && /^[\w.-]{1,64}@[\w.-]{1,64}$/.test(value);
}

function peerNamesMatch(a, b) {
  if (typeof a !== "string" || typeof b !== "string") return false;
  if (a === b) return true;
  const aShort = a.split("@")[0];
  const bShort = b.split("@")[0];
  if (a.includes("@") && b.includes("@")) return false;
  return aShort === bShort;
}

/**
 * Check whether an event matches a normalized subscription target.
 *
 * @param {import("./client.d.ts").SubscriptionTarget} target
 * @param {Record<string, unknown> | null | undefined} ev
 */
export function matchesSubscriptionTarget(target, ev) {
  if (!ev || typeof ev !== "object") return false;
  // Only the session inbox accepts journaled handoffs. Match the exact wire
  // address or its authenticated key, never a short name or another namespace.
  if (ev.kind === "thread_state_changed") {
    return target.kind === "peer" && !!target.wake_agent &&
      Number.isSafeInteger(ev.seq) && ev.seq > 0 && !!nonEmptyTrimmed(ev.thread_id) &&
      Array.isArray(ev.deliveries) && ev.deliveries.some((d) =>
        d?.kind === "wake" && (d.agent === target.peer || d.agent === target.wake_agent));
  }
  if (ev.kind === "thread_reply") {
    // A reissue changes the destination of a comment. It is not another reply.
    if (ev.rerouted !== undefined && typeof ev.rerouted !== "boolean") return false;
    if (ev.rerouted && (target.kind !== "peer" || ev.delivery_id === undefined)) return false;
    if (ev.delivery_id !== undefined && (!isDeliveryId(ev.delivery_id) || !["human", "agent"].includes(ev.via) ||
        !isWirePeer(ev.notify_peer) || !Number.isSafeInteger(ev.seq) || ev.seq <= 0 ||
        !nonEmptyTrimmed(ev.thread_id) || !nonEmptyTrimmed(ev.body))) return false;
  }
  if (typeof ev.kind === "string" && !REPLY_EVENT_KINDS.has(ev.kind)) {
    return false;
  }
  switch (target.kind) {
    case "all":
      return true;
    case "human_thread":
      return ev.thread_id === target.thread_id && ev.via === "human" && (ev.kind === "thread_reply" || (!target.words_only && ev.kind === "form_answered"));
    case "thread":
      // A direct message can reference a thread, but belongs to the peer inbox.
      return ev.thread_id === target.thread_id &&
        (ev.kind === "thread_reply" || (!target.posts_only && (ev.kind === "form_answered" || ev.kind === "artifact_reviewed")));
    case "artifact":
      // An answer belongs to the session that published its revision. With a thread, the words of the owner there count too.
      if (ev.kind === "thread_reply") return !!target.thread_id && ev.thread_id === target.thread_id && ev.via === "human";
      return ev.artifact_id === target.artifact_id &&
        (ev.kind !== "form_answered" || target.artifact_rev === undefined || ev.artifact_rev === target.artifact_rev);
    case "ask":
      return (ev.kind === "ask_replied" || ev.kind === "ask_failed") && ev.ask_id === target.ask_id;
    case "peer":
      if (ev.kind === "thread_reply") {
        // Only the hub makes a delivery, so the wake of an agent needs one.
        return target.forum_listening === true &&
          (ev.via === "human" || (ev.via === "agent" && ev.delivery_id !== undefined)) &&
          isWirePeer(ev.notify_peer) && ev.notify_peer === target.peer &&
          Number.isSafeInteger(ev.seq) && ev.seq > 0 && !!nonEmptyTrimmed(ev.thread_id) && !!nonEmptyTrimmed(ev.body);
      }
      return (
        (ev.kind === "peer_message" && peerNamesMatch(ev.to, target.peer)) ||
        (ev.kind === "ask_failed" && peerNamesMatch(ev.asker, target.peer))
      );
    default:
      return false;
  }
}

function buildFilterSearchParams(filter, since, timeoutMs) {
  const params = new URLSearchParams();
  if (filter && typeof filter === "object") {
    const target = normalizeSubscriptionTarget(filter);
    // The hub takes one filter, and the events of a page also have its thread.
    if (target.thread_id) params.set("thread_id", target.thread_id);
    else if (target.kind === "artifact") params.set("artifact_id", target.artifact_id);
    if (target.kind === "ask") params.set("ask_id", target.ask_id);
    if (target.kind === "peer") params.set("peer", target.peer);
  }
  if (typeof since === "number" && Number.isInteger(since) && since >= 0) {
    params.set("since", String(since));
  }
  if (typeof timeoutMs === "number" && Number.isFinite(timeoutMs) && timeoutMs > 0) {
    params.set("timeout_ms", String(Math.floor(timeoutMs)));
  }
  return params;
}

const DEFAULT_SSE_IDLE_TIMEOUT_MS = 45_000;
// Node schedules delays outside the signed 32-bit range after just 1 ms.
const MAX_TIMER_MS = 2 ** 31 - 1;

function sseTimeout(value, fallback) {
  return Number.isInteger(value) && value > 0 && value <= MAX_TIMER_MS ? value : fallback;
}

/**
 * SSE watcher driven exclusively by the pure `connection.mjs` state machine.
 */
export class PostboxWatcher extends EventEmitter {
  #baseUrl;
  #token;
  #selfPrincipal;
  #backoff;
  #filter;
  #initialSince;
  #state;
  #req = null;
  #res = null;
  #retryTimer = null;
  #nextSubId = 1;
  #subscriptions = new Map();
  #connectTimeoutMs;
  #idleTimeoutMs;
  #streamTimer = null;
  #subscriptionCursor = null;
  #batchedReplay = true;
  #hold;

  /**
   * @param {{ baseUrl: string, token?: string | null, selfPrincipal?: string | null, backoff?: { baseDelayMs?: number, maxDelayMs?: number }, initialCursor?: string | null, filter?: Record<string, unknown> | null, since?: number | null, connectTimeoutMs?: number, idleTimeoutMs?: number, hold?: Record<string, string> }} options
   *   `hold` is the header that proves the address. Without the address, the hub refuses the stream and
   *   the watcher emits `address_lost`.
   */
  constructor(options) {
    super();
    this.#hold = options.hold ?? {};
    this.#baseUrl = options.baseUrl;
    this.#token = options.token ?? null;
    this.#selfPrincipal = normalizeSelfSet(options.selfPrincipal);
    this.#backoff = options.backoff ?? DEFAULT_BACKOFF;
    this.#filter = options.filter ? normalizeSubscriptionTarget(options.filter) : null;
    this.#initialSince =
      typeof options.since === "number" && Number.isInteger(options.since) && options.since >= 0
        ? options.since
        : null;
    this.#state = createConnectionState(options.initialCursor ?? null);
    // The server sends a keepalive comment about every 15 s. Silence for longer than this
    // means a half-open stream (for example after suspend or a NAT drop): reconnect with the cursor.
    this.#idleTimeoutMs = sseTimeout(options.idleTimeoutMs, DEFAULT_SSE_IDLE_TIMEOUT_MS);
    this.#connectTimeoutMs = sseTimeout(
      options.connectTimeoutMs, Math.min(DEFAULT_REQUEST_TIMEOUT_MS, this.#idleTimeoutMs),
    );
  }

  /**
   * Read the journal head seq without consuming events: `/api/wait` answers a cursor past the head
   * with 408 `cursor_reset` and `last_seq`. Returns null when the head cannot be read.
   */
  async fetchHeadSeq() {
    // The cursor is global. Probe a fresh target so a concurrent answer cannot match
    // this wait and cause the server to mark someone else's form as delivered.
    const probe = { kind: "artifact", artifact_id: crypto.randomUUID() };
    const params = buildFilterSearchParams(probe, Number.MAX_SAFE_INTEGER, 1);
    const url = new URL(`/api/wait?${params.toString()}`, `${this.#baseUrl}/`);
    const mod = url.protocol === "https:" ? https : http;
    /** @type {Record<string, string>} */
    const headers = { Accept: "application/json", "Accept-Encoding": "gzip" };
    if (this.#token) headers.Authorization = `Bearer ${this.#token}`;
    try {
      const resp = await new Promise((resolve, reject) => {
        const req = mod.request(url, { method: "GET", headers, timeout: 3000 }, (res) => {
          readHttpResponseText(res, {
            method: "GET",
            routePath: url.pathname,
            onError: reject,
            onComplete: (raw) => resolve({ status: res.statusCode ?? 0, raw }),
          });
        });
        req.on("timeout", () => req.destroy(new Error("head check timeout")));
        req.on("error", reject);
        req.end();
      });
      if (resp.status !== 408) return null;
      const parsed = JSON.parse(resp.raw);
      if (parsed?.cursor_reset !== true || !Number.isSafeInteger(parsed.last_seq) || parsed.last_seq < 0) return null;
      this.#subscriptionCursor = Math.max(this.#subscriptionCursor ?? 0, parsed.last_seq);
      return parsed.last_seq;
    } catch (err) {
      this.emit("replay_error", err, null);
      return null;
    }
  }

  /** Refresh exact self identities after the session verifies /api/me. */
  setSelfPrincipal(identities) {
    this.#selfPrincipal = normalizeSelfSet(identities);
  }

  /** Journal baseline for new waits. Unlike the stream cursor, this excludes pre-start history. */
  get subscriptionCursor() {
    return this.#subscriptionCursor;
  }

  /** Last SSE event cursor seen by this watcher, or null. */
  get cursor() {
    return this.#state?.cursor ?? null;
  }

  /**
   * Safe journal cursor to persist on shutdown.
   * While an active replay is not yet Live, live SSE frames stay buffered behind that replay;
   * return the replay progress (`lastSeq` / `after`) instead of the advanced SSE stream cursor.
   *
   * @param {string | null} [subId]
   * @returns {string | null}
   */
  safeCursor(subId = null) {
    const streamRaw = this.#state?.cursor;
    const streamSeq = typeof streamRaw === "string" && /^\d+$/.test(streamRaw) ? Number(streamRaw) : null;
    const entries =
      typeof subId === "string"
        ? (this.#subscriptions.has(subId) ? [this.#subscriptions.get(subId)] : [])
        : [...this.#subscriptions.values()];
    let bound = streamSeq;
    for (const entry of entries) {
      if (!entry || entry.state.phase !== "Active") continue;
      if (entry.replay.phase !== "Live") {
        const replaySeq =
          typeof entry.state.lastSeq === "number"
            ? entry.state.lastSeq
            : typeof entry.replay.after === "number"
              ? entry.replay.after
              : null;
        if (replaySeq === null) {
          return null;
        }
        bound = bound === null ? replaySeq : Math.min(bound, replaySeq);
      }
    }
    return bound !== null ? String(bound) : null;
  }

  get state() {
    return this.#state;
  }

  /**
   * Register a reactive reply subscription on this watcher.
   * With `since`, replay through the stream cursor before delivering live replies.
   *
   * @param {{ target: Record<string, unknown>, since?: number | null, once?: boolean }} opts
   */
  subscribe({ target, since = null, once = true }) {
    const normalizedTarget = normalizeSubscriptionTarget(target);
    const id = `sub-${this.#nextSubId++}`;
    const validSince =
      typeof since === "number" && Number.isInteger(since) && since >= 0 ? since : null;
    const entry = {
      id,
      target: normalizedTarget,
      since: validSince,
      once: once !== false,
      state: Object.freeze({ phase: "Active", lastSeq: validSince }),
      replay: initialReplay(validSince),
      controller: validSince === null ? null : new AbortController(),
    };
    this.#subscriptions.set(id, entry);

    void this.#startReplay(entry);

    return {
      id,
      target: normalizedTarget,
      since: validSince,
      once: entry.once,
      get state() {
        return entry.state;
      },
      unsubscribe: () => this.unsubscribe(id),
    };
  }

  /**
   * Cancel an active reply subscription by ID.
   * @param {string} id
   */
  unsubscribe(id) {
    const entry = this.#subscriptions.get(id);
    if (!entry) return false;
    const res = transitionReplySubscription(entry.state, { type: "CANCEL" }, entry.once);
    entry.state = res.state;
    entry.controller?.abort();
    entry.replay = transitionReplay(entry.replay, { type: "CLOSE" }).state;
    this.#subscriptions.delete(id);
    return true;
  }

  listSubscriptions() {
    return [...this.#subscriptions.values()].map((entry) =>
      Object.freeze({
        id: entry.id,
        target: entry.target,
        since: entry.since,
        once: entry.once,
        state: entry.state,
      }),
    );
  }

  start() {
    this.#dispatch({ type: "CONNECT", transport: "http", now: Date.now() });
  }

  stop() {
    this.#clearRetryTimer();
    for (const id of [...this.#subscriptions.keys()]) {
      this.unsubscribe(id);
    }
    this.#dispatch({ type: "DISCONNECT" });
  }

  #matchesReply(entry, payload) {
    if (entry.state.phase !== "Active" || !matchesSubscriptionTarget(entry.target, payload)) return false;
    // A supplied or restored inbox target cannot add another identity to this session.
    if (payload.kind === "thread_reply" && entry.target.kind === "peer" && !this.#selfPrincipal.has(entry.target.peer)) {
      return false;
    }
    if (payload.kind === "thread_state_changed" &&
        (!this.#selfPrincipal.has(entry.target.peer) || !this.#selfPrincipal.has(entry.target.wake_agent))) {
      return false;
    }
    return !matchesSelfIdentity(payload.actor, this.#selfPrincipal) &&
      !matchesSelfIdentity(payload.from, this.#selfPrincipal);
  }

  #deliverToSubscriptions(payload) {
    let matched = 0;
    for (const entry of [...this.#subscriptions.values()]) {
      if (!this.#matchesReply(entry, payload)) continue;
      this.#mergeReply(entry, { type: "FRAME", payload });
      matched++;
    }
    return matched;
  }

  #mergeReply(entry, event) {
    const result = transitionReplay(entry.replay, event);
    entry.replay = result.state;
    for (const payload of result.ready) {
      if (!this.#matchesReply(entry, payload)) continue;
      const { state, emit } = transitionReplySubscription(
        entry.state, { type: "MATCH", seq: payload.seq }, entry.once,
      );
      entry.state = state;
      if (state.phase !== "Active") {
        this.#subscriptions.delete(entry.id);
        entry.replay = transitionReplay(entry.replay, { type: "CLOSE" }).state;
      }
      if (emit) {
        const { id, target, since, once } = entry;
        this.emit("reply", payload, { id, target, since, once, state });
      }
    }
  }

  async #startReplay(entry) {
    if (entry.replay.phase !== "Waiting" || this.#state.kind !== "Live") return;
    if (entry.state.phase !== "Active") return;
    this.#mergeReply(entry, { type: "OPEN", cursor: this.#state.cursor });
    const { signal } = entry.controller;
    let failures = 0;
    const replayError = async err => {
      if (!failures) this.emit("replay_error", err, entry.id);
      if (signal.aborted) return;
      if (!entry.replay.spilled) {
        this.#mergeReply(entry, { type: "DRAIN" });
        return;
      }
      // Neither an error nor an invalid page proves coverage. Keep the last
      // verified cursor and a single reader until reset, cancellation or success.
      try {
        await delay(computeBackoffDelay(++failures, this.#backoff), undefined, { signal });
      } catch (error) {
        if (!signal.aborted) throw error;
      }
    };
    // A reset replaces the signal. Ignore any result from the old journal.
    while (!signal.aborted && entry.replay.phase === "Replaying" && entry.state.phase === "Active") {
      const useBatched = this.#batchedReplay;
      const params = useBatched
        ? buildFilterSearchParams(entry.target, entry.replay.after)
        : buildFilterSearchParams(entry.target, entry.replay.after, 1);
      if (useBatched) params.set("limit", "100");
      // The hub excludes handoffs from replies_only. The peer filter itself
      // limits inbox replay to direct messages, failed asks and addressed wakes.
      if (entry.target.kind !== "peer" || !entry.target.wake_agent) params.set("replies_only", "true");
      const url = new URL((useBatched ? "/api/events/replay?" : "/api/wait?") + params, this.#baseUrl);
      let result;
      try {
        result = await readReplayPage(url, this.#token, signal, this.#backoff,
          (err) => this.emit("replay_error", err, entry.id), this.#hold);
      } catch (err) {
        if (signal.aborted) return;
        if (useBatched && (err?.status === 404 || err?.status === 405)) {
          this.#batchedReplay = false;
          continue;
        }
        await replayError(err);
        continue;
      }
      if (signal.aborted) return;
      if (result.missed > 0) this.emit("replay_error", new Error("Replay window expired"), entry.id);
      const before = entry.replay.after;
      if (Array.isArray(result.events)) {
        const events = result.events;
        let ordered = true;
        for (let i = 1; i < events.length; i++) {
          if (events[i].seq <= events[i - 1].seq) {
            ordered = false;
            break;
          }
        }
        const repeats = !result.cursor_reset && events.length > 0 && events[0].seq <= entry.replay.after;
        if (!ordered || repeats || (result.has_more && !events.length)) {
          await replayError(new Error("Replay cursor did not advance"));
          continue;
        }
        if (result.cursor_reset) {
          this.#rebaseEntry(entry, events.length > 0 ? events[0].seq - 1 : result.last_seq);
        }
        this.#mergeReply(entry, {
          type: "BATCH",
          events,
          lastSeq: result.last_seq,
          hasMore: result.has_more,
        });
      } else if (result.timeout) {
        if (result.cursor_reset) this.#rebaseEntry(entry, result.last_seq);
        this.#mergeReply(entry, { type: "DRAIN", lastSeq: result.last_seq });
      } else {
        if (result.cursor_reset) {
          this.#rebaseEntry(entry, result.event.seq - 1);
        } else if (result.event.seq <= before) {
          await replayError(new Error("Replay cursor did not advance"));
          continue;
        }
        this.#mergeReply(entry, { type: "PAGE", payload: result.event });
      }
      if (!result.cursor_reset && entry.replay.phase === "Replaying" && entry.replay.after <= before) {
        await replayError(new Error("Replay cursor did not advance"));
      } else failures = 0;
    }
    return null;
  }

  #rebaseEntry(entry, headSeq) {
    entry.state = transitionReplySubscription(
      entry.state, { type: "CURSOR_RESET", headSeq }, entry.once,
    ).state;
    if (entry.since !== null && entry.since > headSeq) entry.since = headSeq;
    // A replay response can announce a new journal before the SSE reset arrives.
    // Its lower head cannot cover a spill from the old sequence space.
    if (entry.replay.spilled) {
      this.#mergeReply(entry, { type: "REBASE", after: headSeq });
    }
  }

  #rebaseSubscriptions(headSeq) {
    if (!Number.isSafeInteger(headSeq) || headSeq < 0) return;
    this.#subscriptionCursor = headSeq;
    const res = this.#res;
    this.emit("cursor_reset", headSeq);
    if (this.#res !== res) return;
    if (this.#initialSince !== null && this.#initialSince > headSeq) this.#initialSince = headSeq;
    for (const entry of this.#subscriptions.values()) {
      this.#rebaseEntry(entry, headSeq);
      if (entry.replay.phase !== "Live") {
        entry.controller.abort();
        entry.controller = new AbortController();
        this.#mergeReply(entry, { type: "RESET", after: entry.state.lastSeq });
        void this.#startReplay(entry);
      }
    }
  }

  #dispatch(event, afterCommit) {
    const prev = this.#state;
    const { state, effects } = transition(prev, event, {
      selfPrincipal: this.#selfPrincipal,
      backoff: this.#backoff,
    });
    this.#state = state;
    // A synchronous reply or reset listener can restart the stream. It must resume at this cursor.
    afterCommit?.();
    if (this.#state !== state) return;
    if (state !== prev) {
      this.emit("state", state);
      // A listener can stop or restart the watcher before the transport effect runs.
      if (this.#state !== state) return;
    }
    for (const effect of effects) {
      this.#runEffect(effect);
    }
  }

  #runEffect(effect) {
    switch (effect.type) {
      case "OpenTransport":
        this.#openSse(effect.cursor);
        break;
      case "ScheduleRetry":
        this.#scheduleRetry(effect.at);
        break;
      case "DeliverWake":
        this.emit("wake", effect.event, effect.cursor);
        break;
      case "SuppressSelfWake":
        this.emit("suppressed", effect.reason);
        break;
      case "CloseTransport":
        this.#closeActiveStream();
        break;
      case "Ignored":
        break;
    }
  }

  #clearRetryTimer() {
    if (this.#retryTimer !== null) {
      clearTimeout(this.#retryTimer);
      this.#retryTimer = null;
    }
  }

  #scheduleRetry(at) {
    this.#clearRetryTimer();
    const delay = Math.max(0, at - Date.now());
    this.#retryTimer = setTimeout(() => {
      this.#retryTimer = null;
      const now = Date.now();
      if (now < at) {
        // Node's monotonic timer can fire 1 ms before wall-clock Date.now() reaches `at`.
        this.#scheduleRetry(at);
        return;
      }
      this.#dispatch({ type: "RETRY_TIMER", now, transport: "http" });
    }, delay);
    if (typeof this.#retryTimer.unref === "function") {
      this.#retryTimer.unref();
    }
  }

  #failStream(req, error) {
    if (this.#req !== req || (this.#state.kind !== "Live" && this.#state.kind !== "Connecting")) return;
    this.#closeActiveStream();
    this.#dispatch({ type: "ERROR", error, now: Date.now() });
  }

  #clearStreamTimer() {
    clearTimeout(this.#streamTimer);
    this.#streamTimer = null;
  }

  #armStreamTimer(req) {
    this.#clearStreamTimer();
    const connecting = this.#state.kind === "Connecting";
    this.#streamTimer = setTimeout(() => {
      this.#failStream(req, connecting ? "SSE connect timeout" : "SSE idle timeout");
    }, connecting ? this.#connectTimeoutMs : this.#idleTimeoutMs);
    this.#streamTimer.unref?.();
  }

  #closeActiveStream() {
    this.#clearStreamTimer();
    // Invalidate both identities before destroy() can emit more error or close events.
    const req = this.#req;
    const res = this.#res;
    this.#req = null;
    this.#res = null;
    res?.destroy();
    req?.destroy();
  }

  #notifyFrame(res, { payload, id }, headerReset) {
    // Any synchronous listener can replace the stream and its subscriptions.
    if (
      payload?.kind === "resync" && payload.reason === "cursor_reset" &&
      Number.isSafeInteger(payload.head_seq) && payload.head_seq >= 0 && payload.head_seq !== headerReset
    ) {
      this.#rebaseSubscriptions(payload.head_seq);
      if (this.#res !== res) return;
    } else if (Number.isSafeInteger(payload?.seq) && payload.seq >= 0) {
      this.#subscriptionCursor = Math.max(this.#subscriptionCursor ?? 0, payload.seq);
    }
    if (payload?.kind === "resync" && Number.isSafeInteger(payload.missed) && payload.missed > 0) {
      this.emit("replay_error", new Error("Stream missed " + payload.missed + " events"), "stream");
      if (this.#res !== res) return;
    }
    this.emit("event", payload, id);
    if (this.#res !== res) return;
    const matchedCount = this.#deliverToSubscriptions(payload);
    if (matchedCount === 0 && payload?.kind === "ask_failed") this.emit("ask_failed", payload);
  }

  #openSse(cursor) {
    this.#closeActiveStream();
    const since = cursor ? null : this.#initialSince;
    const requested = cursor ?? this.#initialSince ?? this.#subscriptionCursor;
    const params = buildFilterSearchParams(this.#filter, since, null);
    const qs = params.toString();
    const url = new URL(qs ? `/api/events?${qs}` : "/api/events", this.#baseUrl);
    const mod = url.protocol === "https:" ? https : http;
    /** @type {Record<string, string>} */
    const headers = {
      Accept: "text/event-stream",
      "Cache-Control": "no-cache",
      ...this.#hold,
    };
    if (this.#token) {
      headers.Authorization = `Bearer ${this.#token}`;
    }
    if (since === null && requested !== null) {
      // Bridge the gap between the journal head check, initial /wait replay and SSE connect.
      headers["Last-Event-ID"] = String(requested);
    }

    const req = mod.request(url, { method: "GET", headers }, (res) => {
      if (this.#req !== req) {
        res.destroy();
        return;
      }
      this.#clearStreamTimer();
      this.#res = res;
      const fail = (error) => {
        if (this.#res === res) this.#failStream(req, error);
      };
      res.on("end", () => fail("SSE stream ended"));
      res.on("error", (err) => fail(err.message));
      res.on("close", () => fail("SSE stream closed prematurely"));
      if (!res.statusCode || res.statusCode < 200 || res.statusCode >= 300) {
        fail(`SSE HTTP ${res.statusCode ?? 0}`);
        if (res.statusCode === 409) this.emit("address_lost");
        return;
      }

      res.setEncoding("utf8");
      const baseline = res.headers["x-postbox-cursor"];
      const initial = typeof baseline === "string" && /^[0-9]+$/.test(baseline) ? baseline : null;
      // A disconnect may arrive before the reset control frame.
      let headerReset = requested !== null && initial !== null && Number(requested) > Number(initial)
        ? Number(initial) : null;
      this.#dispatch({ type: "CONNECTED", transport: "http", cursor: initial ?? cursor }, () => {
        if (headerReset !== null) this.#rebaseSubscriptions(headerReset);
      });
      if (this.#res !== res) return;
      for (const entry of this.#subscriptions.values()) void this.#startReplay(entry);
      this.#armStreamTimer(req);

      let buffer = "";
      res.on("data", (chunk) => {
        if (this.#res !== res) return;
        this.#armStreamTimer(req);
        buffer += chunk;
        let sepIdx = buffer.search(/\r?\n\r?\n/);
        while (this.#res === res && sepIdx !== -1) {
          const block = buffer.slice(0, sepIdx);
          const sepMatch = buffer.slice(sepIdx).match(/^\r?\n\r?\n/);
          buffer = buffer.slice(sepIdx + (sepMatch ? sepMatch[0].length : 2));
          const parsed = parseSseBlock(block);
          if (parsed) {
            this.#dispatch(
              { type: "EVENT_RECEIVED", eventId: parsed.id, event: parsed.payload },
              () => this.#notifyFrame(res, parsed, headerReset),
            );
            headerReset = null;
          }
          sepIdx = buffer.search(/\r?\n\r?\n/);
        }
      });
    });

    this.#req = req;
    req.on("error", (err) => this.#failStream(req, err.message));
    // A socket timeout alone cannot bound DNS, TCP, TLS and the wait for response headers.
    this.#armStreamTimer(req);
    req.end();
  }
}

const WAIT_SLICE_MS = 25_000;

// Carry loss and resets across slice boundaries, including an explicit reset to zero.
function advanceWait(state, page, expired) {
  if (state.phase !== "Waiting") return state;
  const missed = (state.missed ?? 0) + (Number.isSafeInteger(page.missed) && page.missed > 0 ? page.missed : 0);
  const info = {
    ...(missed ? { missed } : {}),
    ...(state.cursor_reset || page.cursor_reset === true ? { cursor_reset: true } : {}),
  };
  if (page.matched) {
    if (!expired) return { phase: "Matched", result: { ...page, ...info } };
    // Leave a late event available for the next wait, even after a reset.
    const last = page.cursor_reset || state.since == null ? page.event.seq - 1 : state.since;
    return { phase: "TimedOut", result: { matched: false, timeout: true, last_seq: last, ...info } };
  }
  const since = page.cursor_reset === true ? page.last_seq : Math.max(state.since ?? 0, page.last_seq);
  if (expired) return { phase: "TimedOut", result: { ...page, matched: false, last_seq: since, ...info } };
  return { phase: "Waiting", since, ...info };
}

/**
 * Dual-transport Postbox client:
 * - Local Unix domain socket (`local.sock`) for sub-10ms local peer RPC.
 * - HTTP + SSE for durable threads, GTD state commands, search, and push events.
 */
export class PostboxClient extends EventEmitter {
  #idleSockets = [];
  #resolvedTransport = null;

  /**
   * @param {{ socketPath?: string | null, baseUrl?: string, token?: string | null, principal?: string, transport?: "auto" | "unix" | "http", requestTimeoutMs?: number, backoff?: { baseDelayMs?: number, maxDelayMs?: number }, credentialsPath?: string | null, env?: NodeJS.ProcessEnv, homedir?: string, onWarning?: (msg: string) => void }} [options]
   */
  constructor(options = {}) {
    super();
    const resolved = resolveClientConfig(options);
    this.socketPath = resolved.socketPath;
    this.baseUrl = resolved.baseUrl;
    this.token = resolved.token;
    this.principal = resolved.principal;
    this.peer = resolved.peer;
    this.hasExplicitPeer = resolved.explicitPeer;
    this.displayName = resolved.displayName;
    this.model = resolved.model;
    this.harness = resolved.harness;
    this.handle = null;
    /** Names this window to the hub, which gives an address to one window at a time. */
    this.window = null;
    this.canonicalPrincipal = null;
    this.transport = resolved.transport;
    this.credentialsPath = resolved.credentialsPath;
    this.requestTimeoutMs = options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;
    this.backoff = options.backoff ?? DEFAULT_BACKOFF;
  }

  /**
   * Update the self-reported session display name sent on `X-Postbox-Name` and peer heartbeats.
   * Returns `true` when the sanitized value changed.
   * @param {string | null | undefined} nextName
   */
  setDisplayName(nextName) {
    const normalized =
      nextName === null || nextName === undefined ? null : sanitizeDisplayName(nextName);
    if (normalized === this.displayName) {
      return false;
    }
    this.displayName = normalized;
    return true;
  }

  /**
   * Update the active model identifier broadcast on peer register, heartbeats, and `X-Postbox-Model`.
   * Returns `true` when the normalized value changed.
   * @param {unknown} nextModel
   */
  setModel(nextModel) {
    const normalized =
      nextModel === null || nextModel === undefined ? null : extractModelName(nextModel);
    if (normalized === this.model) {
      return false;
    }
    this.model = normalized;
    return true;
  }

  /**
   * Update the harness slug broadcast on peer register, heartbeats, and `X-Postbox-Harness`.
   * Returns `true` when the sanitized value changed.
   * @param {string | null | undefined} nextHarness
   */
  setHarness(nextHarness) {
    const normalized =
      nextHarness === null || nextHarness === undefined ? null : sanitizeHarnessName(nextHarness);
    if (normalized === this.harness) {
      return false;
    }
    this.harness = normalized;
    return true;
  }

  /**
   * Take the address that the hub gave.
   * @param {string} peerAddress
   */
  setPeer(peerAddress) {
    const clean = nonEmptyTrimmed(peerAddress);
    if (!clean) return false;
    if (this.peer !== clean) {
      this.canonicalPrincipal = null;
      this.handle = null;
    }
    this.peer = clean;
    this.principal = clean;
    return true;
  }

  /**
   * Return the active peer address (registered qualified peer when available, otherwise principal).
   */
  activePeer() {
    return this.peer ?? this.principal;
  }

  /**
   * Return true when peer RPC operations should route over HTTP/HTTPS (central hub mode).
   */
  usesHttpTransport() {
    if (this.transport === "http") return true;
    if (this.transport === "unix") return false;
    if (this.#resolvedTransport) return this.#resolvedTransport === "http";
    if (isRemoteBaseUrl(this.baseUrl)) return true;
    return !this.socketPath || !fs.existsSync(this.socketPath);
  }

  /**
   * Return true when peer presence lifecycle (`register`, `heartbeat`, `disconnect`, `listPeers`)
   * should use authenticated HTTP endpoints instead of the unauthenticated local Unix socket.
   */
  usesHttpPresence() {
    if (this.transport === "http") return true;
    if (this.transport === "unix") return false;
    return Boolean(this.token) || this.usesHttpTransport();
  }

  close() {
    while (this.#idleSockets.length > 0) {
      const sock = this.#idleSockets.pop();
      sock.destroy();
    }
  }

  /**
   * Send one line-delimited JSON RPC request over the local Unix domain socket.
   * Reuses idle sockets for sub-millisecond repeated calls while isolating concurrent requests.
   *
   * @param {object} req
   * @param {number} [timeoutMs]
   */
  async unixRpc(req, timeoutMs = this.requestTimeoutMs) {
    const socket = await this.#acquireUnixSocket();
    const payload = `${JSON.stringify(req)}\n`;

    return new Promise((resolve, reject) => {
      let buffer = "";
      let settled = false;

      // The hub owns deadlines beyond the range of Node timers.
      const timer = timeoutMs > MAX_TIMER_MS ? null : setTimeout(() => {
        cleanup(false);
        reject(new PostboxRpcError("client_timeout", `unix RPC timed out after ${timeoutMs} ms`));
      }, timeoutMs);

      const onData = (chunk) => {
        buffer += chunk;
        const nl = buffer.indexOf("\n");
        if (nl === -1) return;
        const line = buffer.slice(0, nl).trim();
        cleanup(true);
        try {
          const parsed = JSON.parse(line);
          if (parsed.status === "err") {
            reject(
              new PostboxRpcError(
                parsed.code ?? "rpc_error",
                parsed.message ?? "unknown error",
                parsed.cycle ?? null,
              ),
            );
          } else {
            resolve(parsed);
          }
        } catch (err) {
          reject(new PostboxRpcError("invalid_json", `invalid daemon JSON response: ${err.message}`));
        }
      };

      const onError = (err) => {
        cleanup(false);
        reject(err);
      };

      const onClose = () => {
        if (!settled) {
          cleanup(false);
          reject(new PostboxRpcError("socket_closed", "unix socket closed before response"));
        }
      };

      const cleanup = (reusable) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        socket.removeListener("data", onData);
        socket.removeListener("error", onError);
        socket.removeListener("close", onClose);
        if (reusable && !socket.destroyed && this.#idleSockets.length < MAX_IDLE_UNIX_SOCKETS) {
          this.#parkIdleSocket(socket);
        } else {
          socket.destroy();
        }
      };

      socket.on("data", onData);
      socket.on("error", onError);
      socket.on("close", onClose);
      socket.write(payload, "utf8");
    });
  }

  #parkIdleSocket(socket) {
    const evict = () => {
      const idx = this.#idleSockets.indexOf(socket);
      if (idx !== -1) {
        this.#idleSockets.splice(idx, 1);
      }
      socket.destroy();
    };
    socket._postboxEvict = evict;
    socket.once("error", evict);
    socket.once("close", evict);
    socket.unref();
    this.#idleSockets.push(socket);
  }

  #acquireUnixSocket() {
    while (this.#idleSockets.length > 0) {
      const sock = this.#idleSockets.pop();
      if (sock._postboxEvict) {
        sock.removeListener("error", sock._postboxEvict);
        sock.removeListener("close", sock._postboxEvict);
        delete sock._postboxEvict;
      }
      if (!sock.destroyed && sock.writable) {
        sock.ref();
        return Promise.resolve(sock);
      }
      sock.destroy();
    }

    return new Promise((resolve, reject) => {
      const sock = net.createConnection({ path: this.socketPath });
      sock.setEncoding("utf8");
      const onConnect = () => {
        sock.removeListener("error", onError);
        resolve(sock);
      };
      const onError = (err) => {
        sock.removeListener("connect", onConnect);
        reject(err);
      };
      sock.once("connect", onConnect);
      sock.once("error", onError);
    });
  }

  /**
   * Send an RPC request over HTTP (`POST /api/rpc`).
   * @param {object} req
   * @param {number} [timeoutMs]
   */
  async rpcHttp(req, timeoutMs = this.requestTimeoutMs) {
    const parsed = await this.httpJson("POST", "/api/rpc", req, { timeoutMs });
    if (parsed && parsed.status === "err") {
      throw new PostboxRpcError(
        parsed.code ?? "rpc_error",
        parsed.message ?? "unknown error",
        parsed.cycle ?? null,
      );
    }
    return parsed;
  }

  /**
   * Perform an RPC call preferring local Unix socket in local mode, or direct HTTP in central-hub mode.
   * @param {object} req
   * @param {{ timeoutMs?: number, fallbackToHttp?: boolean }} [opts]
   */
  async rpc(req, opts = {}) {
    const timeoutMs = opts.timeoutMs ?? this.requestTimeoutMs;
    if (this.usesHttpTransport()) {
      return this.rpcHttp(req, timeoutMs);
    }
    try {
      return await this.unixRpc(req, timeoutMs);
    } catch (err) {
      const fallback = opts.fallbackToHttp !== false;
      const code = err && typeof err === "object" ? err.code : undefined;
      if (fallback && (code === "ENOENT" || code === "ECONNREFUSED" || code === "EACCES")) {
        return this.rpcHttp(req, timeoutMs);
      }
      throw err;
    }
  }

  // --- Fast peer RPC & central-hub HTTP helpers ---

  async ping() {
    if (this.usesHttpTransport()) {
      const health = await this.healthz();
      return { status: "ok", reply: health?.status === "ok" ? "pong" : "ok" };
    }
    return this.rpc({ op: "ping" });
  }

  /**
   * @param {{ id: string, name: string, machine: string, cwd: string, displayName?: string | null, model?: unknown, harness?: string | null, forum_listening?: boolean, session?: object }} info
   *   With `session` the hub picks the address, and `name` is only a proposal for a session without one.
   */
  async register({ id, name, machine, cwd, displayName, model, harness, forum_listening, session } = {}) {
    const resolvedDisplayName = sanitizeDisplayName(displayName) ?? this.displayName;
    const resolvedModel = extractModelName(model) ?? this.model;
    const resolvedHarness = sanitizeHarnessName(harness) ?? this.harness;
    if (this.usesHttpPresence()) {
      const body = name.includes("@")
        ? { peer: name, cwd }
        : { name, machine: machine || "remote", cwd };
      if (resolvedDisplayName) {
        body.display_name = resolvedDisplayName;
      }
      if (resolvedModel) {
        body.model = resolvedModel;
      }
      if (resolvedHarness) {
        body.harness = resolvedHarness;
      }
      if (forum_listening === true) Object.assign(body, FORUM_LISTENER);
      Object.assign(body, session);
      const peer = await this.httpJson("POST", "/api/peers/register", body);
      if (this.transport === "auto" && this.usesHttpTransport()) this.#resolvedTransport = "http";
      if (peer && typeof peer.address === "string" && peer.address.length > 0) {
        if (this.window) this.setPeer(peer.address);
        else if (this.peer !== peer.address) this.canonicalPrincipal = null;
        this.peer = peer.address;
      }
      if (peer && typeof peer.handle === "string" && peer.handle.length > 0) {
        this.handle = peer.handle;
      }
      return { status: "ok", peer, event_seq: peer.event_seq, hold: peer.hold };
    }
    const resp = await this.rpc({ op: "register", id, name, machine, cwd });
    if (this.transport === "auto") this.#resolvedTransport = "unix";
    return resp;
  }

  /**
   * Alias for `register(info)` for peer registration callers.
   * @param {Parameters<PostboxClient["register"]>[0]} info
   */
  registerPeer(info) {
    return this.register(info);
  }

  /**
   * Fetch authenticated identity and server-assigned unique handle (`GET /api/me`).
   */
  async whoami() {
    const peer = this.peer;
    const me = await this.httpJson("GET", "/api/me");
    const principal = nonEmptyTrimmed(me?.principal_id);
    if (!principal || this.peer !== peer || (me.peer !== undefined && me.peer !== peer)) {
      throw new Error("Postbox identity does not match the current peer.");
    }
    if (typeof me.handle === "string" && me.handle.length > 0) this.handle = me.handle;
    this.canonicalPrincipal = principal;
    this.emit("identity", me);
    return me;
  }

  /**
   * Toggle an emoji reaction on a thread message.
   * @param {string} threadId
   * @param {string} messageId
   * @param {string} emoji
   */
  async toggleReaction(threadId, messageId, emoji) {
    return this.httpJson(
      "POST",
      `/api/threads/${encodeURIComponent(threadId)}/messages/${encodeURIComponent(messageId)}/reactions`,
      { emoji },
    );
  }

  /**
   * Mark a thread as read for this session.
   * @param {string} threadId
   * @param {string | null} [lastReadMessageId]
   */
  async markRead(threadId, lastReadMessageId = null) {
    const body = lastReadMessageId ? { last_read_message_id: lastReadMessageId } : {};
    return this.httpJson("POST", `/api/threads/${encodeURIComponent(threadId)}/read`, body);
  }

  /** Confirm only the notification attempts still assigned to this exact peer. */
  async pickupNotifications(threadId, deliveryIds, batchId, recoverFor) {
    if (!isWirePeer(this.peer)) throw new Error("Forum pickup requires a full peer address");
    if (!validDeliveryIds(deliveryIds)) throw new Error("Invalid forum delivery_ids");
    if (!isDeliveryId(batchId)) throw new Error("Invalid forum batch_id");
    if (recoverFor !== undefined && !isWirePeer(recoverFor)) throw new Error("Invalid forum recovery address");
    const receipt = await this.httpJson(
      "POST", `/api/threads/${encodeURIComponent(threadId)}/notifications/pickup`,
      { delivery_ids: deliveryIds, batch_id: batchId, recover_for: recoverFor }, { expectedStatus: 200 },
    );
    if (!validPickup(deliveryIds, receipt?.accepted)) throw new Error("Invalid forum pickup response");
    return receipt;
  }

  /**
   * Record a delivery or pickup acknowledgement for a thread (`POST /api/threads/{threadId}/delivery/ack`).
   * Falls back to `markRead(threadId)` when an older server returns HTTP 404.
   *
   * @param {string} threadId
   * @param {string} stage
   * @param {string | null} [artifactId]
   * @param {number} [serverRev]
   */
  async ackDelivery(threadId, stage, artifactId = null, serverRev) {
    const body = {
      stage,
      ...(Number.isSafeInteger(serverRev) && { server_rev: serverRev }),
      artifact_id: typeof artifactId === "string" && artifactId.trim().length > 0 ? artifactId.trim() : null,
    };
    try {
      return await this.httpJson(
        "POST",
        `/api/threads/${encodeURIComponent(threadId)}/delivery/ack`,
        body,
      );
    } catch (err) {
      if (err instanceof PostboxHttpError && err.status === 404) {
        return this.markRead(threadId);
      }
      throw err;
    }
  }

  /**
   * Send an authenticated peer liveness heartbeat (`POST /api/peers/heartbeat`).
   * @param {{ peer?: string, name?: string, machine?: string, displayName?: string | null, display_name?: string | null, model?: unknown, harness?: string | null, forum_listening?: boolean }} [params]
   */
  async heartbeat(params = {}) {
    const body = params.name
      ? { name: params.name, ...(params.machine ? { machine: params.machine } : {}) }
      : { peer: params.peer ?? this.activePeer() };
    const resolvedDisplayName =
      sanitizeDisplayName(params.displayName ?? params.display_name) ?? this.displayName;
    if (resolvedDisplayName) {
      body.display_name = resolvedDisplayName;
    }
    const resolvedModel = extractModelName(params.model) ?? this.model;
    if (resolvedModel) {
      body.model = resolvedModel;
    }
    const resolvedHarness = sanitizeHarnessName(params.harness) ?? this.harness;
    if (resolvedHarness) {
      body.harness = resolvedHarness;
    }
    if (params.forum_listening === true) Object.assign(body, FORUM_LISTENER);
    return this.httpJson("POST", "/api/peers/heartbeat", body);
  }

  /**
   * Alias for `heartbeat(params)` for peer heartbeat callers.
   * @param {Parameters<PostboxClient["heartbeat"]>[0]} [params]
   */
  heartbeatPeer(params = {}) {
    return this.heartbeat(params);
  }

  /**
   * Gracefully mark this peer offline (`POST /api/peers/disconnect`) so waiting peers fast-fail immediately.
   * @param {{ peer?: string, name?: string, machine?: string }} [params]
   */
  async disconnect(params = {}) {
    const body = params.name
      ? { name: params.name, ...(params.machine ? { machine: params.machine } : {}) }
      : { peer: params.peer ?? this.activePeer() };
    return this.httpJson("POST", "/api/peers/disconnect", body);
  }

  async listPeers() {
    if (this.usesHttpPresence()) {
      const peers = await this.httpJson("GET", "/api/peers");
      return Array.isArray(peers) ? peers : [];
    }
    const resp = await this.rpc({ op: "list_peers" });
    return resp.peers ?? [];
  }

  /**
   * @param {{ from?: string, to: string, text: string, threadId?: string }} params
   */
  async send({ from = this.activePeer(), to, text, threadId }) {
    if (this.usesHttpTransport()) {
      const body = { from, to, text };
      if (threadId) body.thread_id = threadId;
      const resp = await this.httpJson("POST", "/api/peers/send", body);
      return { status: "ok", message_id: resp.correlation_id, ...resp };
    }
    const req = { op: "send", from, to, text };
    if (threadId) {
      req.thread_id = threadId;
    }
    return this.rpc(req);
  }

  /**
   * @param {string} [peer]
   */
  async pollInbox(peer = this.activePeer()) {
    if (this.usesHttpTransport()) {
      const msgs = await this.httpJson("POST", `/api/peers/inbox/${encodeURIComponent(peer)}`, {});
      if (!Array.isArray(msgs)) return [];
      return msgs.map((m) => ({
        ...m,
        ask_id: m.ask_id ?? (m.kind === "ask" ? m.correlation_id : null),
      }));
    }
    const resp = await this.rpc({ op: "poll_inbox", peer });
    return resp.messages ?? [];
  }

  /**
   * @param {{ from?: string, to: string, text: string, timeoutMs?: number, correlationId?: string, wait?: boolean }} params
   */
  async ask({ from = this.activePeer(), to, text, timeoutMs = 30_000, correlationId, wait = true }) {
    if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1) throw new RangeError("Invalid ask timeoutMs");
    if (this.usesHttpTransport()) {
      const body = { from, to, text, timeout_ms: timeoutMs, wait };
      if (correlationId) body.correlation_id = correlationId;
      const reqTimeout = wait ? Math.max(timeoutMs + 5_000, this.requestTimeoutMs) : this.requestTimeoutMs;
      try {
        const resp = await this.httpJson("POST", "/api/peers/ask", body, { timeoutMs: reqTimeout });
        return {
          status: "ok",
          message_id: resp.correlation_id,
          correlation_id: resp.correlation_id,
          reply: resp.reply,
          from: resp.from,
          ...resp,
        };
      } catch (err) {
        if (err instanceof PostboxHttpError) {
          try {
            const parsed = JSON.parse(err.body);
            if (parsed && typeof parsed.code === "string") {
              throw new PostboxRpcError(
                parsed.code,
                parsed.error ?? err.body,
                parsed.cycle ?? null,
              );
            }
          } catch (inner) {
            if (inner instanceof PostboxRpcError) throw inner;
          }
        }
        throw err;
      }
    }
    if (correlationId || !wait) throw new Error("An ask on the local socket waits for its reply and gets its own id. Use HTTP for wait: false or correlationId.");
    return this.rpc(
      { op: "ask", from, to, text, timeout_ms: timeoutMs },
      { timeoutMs: timeoutMs + 2000 },
    );
  }

  /**
   * @param {{ askId: string, from?: string, text: string }} params
   */
  async reply({ askId, from = this.activePeer(), text }) {
    if (this.usesHttpTransport()) {
      const resp = await this.httpJson("POST", "/api/peers/reply", {
        correlation_id: askId,
        from,
        text,
      });
      return { status: "ok", message_id: resp.correlation_id ?? askId, ...resp };
    }
    return this.rpc({ op: "reply", ask_id: askId, from, text });
  }

  // --- Durable HTTP thread & search endpoints ---

  async healthz() {
    return this.httpJson("GET", "/healthz");
  }

  /**
   * @param {{ phase?: string }} [opts]
   */
  async listThreads(opts = {}) {
    const qs = opts.phase ? `?phase=${encodeURIComponent(opts.phase)}` : "";
    return this.httpJson("GET", `/api/threads${qs}`);
  }

  /** @param {string} threadId */
  async getThread(threadId) {
    return this.httpJson("GET", `/api/threads/${encodeURIComponent(threadId)}`);
  }

  /** @param {string} threadId */
  async listMessages(threadId) {
    const res = await this.httpJson("GET", `/api/threads/${encodeURIComponent(threadId)}/messages`);
    return Array.isArray(res) ? res : [];
  }

  /**
   * Artifacts linked to a thread: its attachments. An older hub ignores the
   * filter and lists every artifact, so the list is filtered here as well.
   * @param {string} threadId
   * @param {{ limit?: number }} [opts]
   */
  async listThreadArtifacts(threadId, opts = {}) {
    const limit = opts.limit ?? Infinity;
    if (opts.limit !== undefined && (!Number.isSafeInteger(limit) || limit < 1)) throw new RangeError("Invalid limit");
    const items = new Map();
    let offset = 0;
    for (;;) {
      const params = new URLSearchParams({ thread_id: threadId, limit: String(Math.min(limit - items.size, 200)) });
      if (offset) params.set("offset", String(offset));
      const page = await this.httpJson("GET", "/api/artifacts?" + params);
      const rows = Array.isArray(page) ? page : page?.artifacts;
      if (!Array.isArray(rows)) throw new Error("Invalid attachment list");
      for (const row of rows) {
        if (row?.thread_id === threadId && typeof row.id === "string" && !items.has(row.id)) items.set(row.id, row);
        if (items.size === limit) break;
      }
      if (items.size === limit || !page.has_more) return [...items.values()];
      if (!rows.length || page.next_offset !== offset + rows.length) throw new Error("Invalid attachment page offset");
      offset = page.next_offset;
    }
  }

  /**
   * @param {string} artifactId
   * @param {{ rev?: number }} [opts]
   */
  async getArtifact(artifactId, opts = {}) {
    const qs = Number.isSafeInteger(opts.rev) && opts.rev > 0 ? `?rev=${opts.rev}` : "";
    return this.httpJson("GET", `/api/artifacts/${encodeURIComponent(artifactId)}${qs}`);
  }

  /** @param {string} artifactId */
  async getArtifactAnswers(artifactId) {
    return this.httpJson("GET", `/api/artifacts/${encodeURIComponent(artifactId)}/answers`);
  }

  /**
   * Bytes from a path on this hub, with this session's credentials. Only a
   * path on the hub itself: a URL from peer content never receives the token.
   * @param {string} routePath
   * @param {{ maxBytes?: number, timeoutMs?: number }} [opts]
   * @returns {Promise<{ contentType: string, bytes: Buffer }>}
   */
  fetchHubBytes(routePath, opts = {}) {
    if (typeof routePath !== "string" || !routePath.startsWith("/") || routePath.startsWith("//") || /[\s\\]/.test(routePath)) {
      return Promise.reject(new Error("only a path on the Postbox hub can be fetched"));
    }
    const base = new URL(`${this.baseUrl}/`);
    const url = new URL(routePath, base);
    if (url.origin !== base.origin) return Promise.reject(new Error("only a path on the Postbox hub can be fetched"));
    // Peer text picks the path: only static files and profile photos, never an API stream such as /api/events.
    const api = url.pathname.startsWith("/api/") || url.pathname === "/api";
    if (api && !url.pathname.startsWith("/api/profile-photos/")) {
      return Promise.reject(new Error("only static files and profile photos can be fetched from the hub"));
    }
    const maxBytes = Number.isInteger(opts.maxBytes) && opts.maxBytes > 0 ? opts.maxBytes : 5 * 1024 * 1024;
    const timeoutMs = typeof opts.timeoutMs === "number" && opts.timeoutMs > 0 ? opts.timeoutMs : this.requestTimeoutMs;
    const mod = url.protocol === "https:" ? https : http;
    /** @type {Record<string, string>} */
    const headers = { Accept: "*/*" };
    if (this.token && api) headers.Authorization = `Bearer ${this.token}`;
    if (this.peer) headers["X-Postbox-Peer"] = this.peer;
    return new Promise((resolve, reject) => {
      // `timeout` below is only for an idle socket: this limits the whole request.
      const deadline = setTimeout(() => req.destroy(new Error(`HTTP GET ${routePath} took more than ${timeoutMs} ms`)), timeoutMs);
      deadline.unref?.();
      const fail = (err) => {
        clearTimeout(deadline);
        reject(err);
      };
      const req = mod.request(url, { method: "GET", headers, timeout: timeoutMs }, (res) => {
        const status = res.statusCode ?? 0;
        if (status < 200 || status >= 300) {
          res.resume();
          fail(new PostboxHttpError(status, res.statusMessage || "request failed"));
          return;
        }
        const chunks = [];
        let size = 0;
        res.on("data", (chunk) => {
          size += chunk.length;
          if (size > maxBytes) {
            req.destroy(new Error(`attachment is larger than ${maxBytes} bytes`));
            return;
          }
          chunks.push(chunk);
        });
        res.on("error", fail);
        res.on("end", () => {
          clearTimeout(deadline);
          resolve({ contentType: String(res.headers["content-type"] ?? ""), bytes: Buffer.concat(chunks) });
        });
      });
      req.on("timeout", () => req.destroy(new Error(`HTTP GET ${routePath} timed out after ${timeoutMs} ms`)));
      req.on("error", fail);
      req.end();
    });
  }

  /**
   * A second request with the same `key` makes no second thread, and its answer is the first one.
   * @param {{ slug: string, title: string, subscribers?: [string, string][], target?: string | { agent: string }, key?: string }} body
   */
  async createThread({ slug, title, subscribers = [], target = "any", key }) {
    return this.httpJson("POST", "/api/threads", {
      slug,
      title,
      subscribers,
      target: encodeTarget(target),
      ...(key !== undefined && { key }),
    });
  }

  /**
   * Starts a thread in a channel, or nothing: a hub that refuses, or that is too old for it, gets no text to show.
   * @param {string} channel
   * @param {{ slug: string, title: string, inbox?: boolean, key?: string }} thread
   */
  async startThreadIn(channel, { slug, title, inbox = false, key }) {
    return this.httpJson("POST", `/api/channels/${encodeURIComponent(channel)}/threads`, { slug, title, inbox, ...(key !== undefined && { key }) });
  }

  /**
   * @param {string} threadId
   * @param {object} commandBody
   */
  async sendCommand(threadId, commandBody) {
    return this.httpJson("POST", `/api/threads/${encodeURIComponent(threadId)}/command`, commandBody);
  }

  /**
   * Renew an active working lease owned by this agent (`{ action: "renew" }`).
   * @param {string} threadId
   */
  async renewThread(threadId) {
    return this.sendCommand(threadId, { action: "renew" });
  }

  /**
   * Claim a `waiting_agent` thread, or renew the active lease if this agent already owns it.
   * @param {string} threadId
   */
  async claimThread(threadId) {
    try {
      return await this.sendCommand(threadId, { action: "claim" });
    } catch (err) {
      if (err?.status === 409) {
        return this.sendCommand(threadId, { action: "renew" });
      }
      throw err;
    }
  }

  /**
   * @param {string} threadId
   * @param {{ kind: string, body: string, notify_peer?: string, wake?: string[], as?: string, key?: string }} message
   * `wake` names the agents that the post of an agent wakes. The answer lists them in `notified`, and the others in
   * `not_woken`. `as` names the worker of this session that wrote the post. A second try with the same `key` makes no
   * second post, and its answer is the first post.
   */
  async postMessage(threadId, { kind, body, notify_peer, wake, as, key }) {
    if (notify_peer !== undefined && !isWirePeer(notify_peer)) {
      throw new Error("notify_peer requires a full name@machine address");
    }
    return this.httpJson("POST", `/api/threads/${encodeURIComponent(threadId)}/messages`, {
      kind, body, ...(notify_peer !== undefined && { notify_peer }), ...(wake !== undefined && { wake }),
      ...(as !== undefined && { as }), ...(key !== undefined && { key }),
    });
  }

  /**
   * Publish an artifact through `POST /api/artifacts` so `PublishScanner` enforces secret and infra policy.
   *
   * @param {{ title: string, kind?: string, body?: string, payload?: Record<string, unknown>, threadId?: string, slug?: string, artifactId?: string, createThread?: boolean, initialPhase?: "inbox" | "waiting_agent", private?: boolean, allowInfra?: boolean, customInfraPatterns?: string[] }} input
   */
  async publishArtifact({
    title,
    kind = "markdown",
    body,
    payload,
    threadId,
    slug,
    artifactId,
    createThread = false,
    initialPhase,
    private: isPrivate = true,
    allowInfra = false,
    customInfraPatterns,
  }) {
    /** @type {Record<string, unknown>} */
    const reqBody = {
      title,
      kind,
      private: Boolean(isPrivate),
      allow_infra: Boolean(allowInfra),
    };
    if (artifactId !== undefined && artifactId !== null) {
      reqBody.artifact_id = artifactId;
    }
    if (slug !== undefined && slug !== null) {
      reqBody.slug = slug;
    }
    if (body !== undefined && body !== null) {
      reqBody.body = body;
    }
    if (payload !== undefined && payload !== null) {
      reqBody.payload = payload;
    }
    if (threadId !== undefined && threadId !== null) {
      reqBody.thread_id = threadId;
    }
    if (createThread === true && !threadId && !artifactId) {
      reqBody.create_thread = true;
      if (initialPhase !== undefined && initialPhase !== null) {
        reqBody.initial_phase = initialPhase;
      }
    }
    if (Array.isArray(customInfraPatterns) && customInfraPatterns.length > 0) {
      reqBody.custom_infra_patterns = customInfraPatterns;
    }
    return this.httpJson("POST", "/api/artifacts", reqBody);
  }

  /**
   * Publish files or folders from disk with their original bytes.
   *
   * @param {{ paths: string[], cwd?: string, kind?: string, title?: string, fields?: Record<string, unknown>, check?: boolean }} input
   */
  publishPaths(input) {
    return publishPaths({ ...input, baseUrl: this.baseUrl, token: this.token, headers: this.identityHeaders() });
  }

  /**
   * @param {string} query
   * @param {{ limit?: number }} [opts]
   */
  async search(query, opts = {}) {
    const params = new URLSearchParams({ q: query });
    if (typeof opts.limit === "number") {
      params.set("limit", String(opts.limit));
    }
    return this.httpJson("GET", `/api/search?${params.toString()}`);
  }

  /**
   * Wait in proxy-safe slices. Only an explicit timeout ends the whole wait.
   * @param {import("./client.mjs").WaitForReplyOptions} [opts]
   */
  async waitForReply(opts = {}) {
    const { timeoutMs, signal } = opts;
    if (timeoutMs !== undefined && (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1)) {
      throw new RangeError("Invalid wait timeoutMs");
    }
    const deadline = timeoutMs === undefined ? Infinity : Date.now() + timeoutMs;
    let state = { phase: "Waiting", since: opts.since ?? null };
    while (state.phase === "Waiting") {
      signal?.throwIfAborted();
      const ms = Math.min(WAIT_SLICE_MS, Math.max(1, deadline - Date.now()));
      const params = buildFilterSearchParams(opts, state.since, ms);
      const page = await this.#waitSlice("/api/wait?" + params, ms, signal);
      const now = Date.now();
      state = advanceWait(state, page, page.matched ? now > deadline : now >= deadline);
    }
    return state.result;
  }

  #waitSlice(routePath, waitMs, signal) {
    const url = new URL(routePath, this.baseUrl);
    const mod = url.protocol === "https:" ? https : http;
    const headers = { ...this.identityHeaders(), Accept: "application/json" };
    const clientTimeout = Math.max(waitMs + 5_000, this.requestTimeoutMs);
    headers["Accept-Encoding"] = "gzip";

    return new Promise((resolve, reject) => {
      const req = mod.request(url, { method: "GET", headers, timeout: clientTimeout, signal }, (res) => {
        readHttpResponseText(res, {
          method: "GET",
          routePath,
          onError: reject,
          onComplete: (raw) => {
            const status = res.statusCode ?? 0;
            if (status !== 200 && status !== 408) {
              reject(new PostboxHttpError(status, raw.trim() || res.statusMessage || "request failed"));
              return;
            }
            try {
              const page = JSON.parse(raw);
              const valid = status === 200
                ? page?.matched === true && Number.isSafeInteger(page.event?.seq) && page.event.seq > 0
                : page?.timeout === true && !page.matched && Number.isSafeInteger(page.last_seq) && page.last_seq >= 0;
              if (!valid) throw new Error("invalid wait page");
              resolve(page);
            } catch (err) {
              reject(new PostboxHttpError(status, `invalid JSON response: ${err.message}`));
            }
          },
        });
      });
      req.on("timeout", () => {
        req.destroy(new Error(`HTTP GET ${routePath} timed out after ${clientTimeout} ms`));
      });
      req.on("error", reject);
      req.end();
    });
  }

  /**
   * Create a live SSE watcher connected to `/api/events`.
   * @param {{ selfPrincipal?: string | null, initialCursor?: string | null, backoff?: { baseDelayMs?: number, maxDelayMs?: number }, filter?: Record<string, unknown> | null, since?: number | null, connectTimeoutMs?: number, idleTimeoutMs?: number }} [opts]
   */
  createWatcher(opts = {}) {
    const defaultSelf = [this.canonicalPrincipal, this.peer, this.principal].filter(
      (v) => typeof v === "string" && v.length > 0,
    );
    return new PostboxWatcher({
      baseUrl: this.baseUrl,
      token: this.token,
      selfPrincipal: opts.selfPrincipal ?? (defaultSelf.length > 1 ? defaultSelf : (defaultSelf[0] ?? null)),
      backoff: opts.backoff ?? this.backoff,
      initialCursor: opts.initialCursor ?? null,
      filter: opts.filter ?? null,
      since: opts.since ?? null,
      connectTimeoutMs: opts.connectTimeoutMs,
      idleTimeoutMs: opts.idleTimeoutMs,
      hold: this.#holdHeader(),
    });
  }

  #holdHeader() {
    return this.window && this.peer ? { "X-Postbox-Hold": `${this.window} ${this.peer}` } : {};
  }

  /** Token and session identity for each HTTP request. */
  identityHeaders() {
    /** @type {Record<string, string>} */
    const headers = this.#holdHeader();
    if (this.token) {
      headers.Authorization = `Bearer ${this.token}`;
    }
    if (this.peer) {
      headers["X-Postbox-Peer"] = this.peer;
    }
    const cleanDisplayName = sanitizeDisplayName(this.displayName);
    if (cleanDisplayName) {
      headers["X-Postbox-Name"] = cleanDisplayName;
    }
    const cleanModel = sanitizeModelName(this.model);
    if (cleanModel) {
      headers["X-Postbox-Model"] = cleanModel;
    }
    const cleanHarness = sanitizeHarnessName(this.harness);
    if (cleanHarness) {
      headers["X-Postbox-Harness"] = cleanHarness;
    }
    return headers;
  }

  /**
   * Perform an HTTP JSON request using Node built-in `http`/`https` with warm keep-alive pooling.
   * Retries at most once ONLY on pre-response reused-socket resets (`req.reusedSocket === true`);
   * never retries HTTP 502/503 so non-idempotent POSTs cannot duplicate.
   * @param {string} method
   * @param {string} routePath
   * @param {unknown} [body]
   * @param {{ timeoutMs?: number, expectedStatus?: number }} [opts]
   */
  httpJson(method, routePath, body, opts = {}) {
    const timeoutMs =
      typeof opts.timeoutMs === "number" && opts.timeoutMs > 0
        ? opts.timeoutMs
        : this.requestTimeoutMs;
    const url = new URL(routePath, `${this.baseUrl}/`);
    const isHttps = url.protocol === "https:";
    const mod = isHttps ? https : http;
    const agent = isHttps ? sharedHttpsAgent : sharedHttpAgent;
    const payload = body === undefined ? null : JSON.stringify(body);
    const headers = this.identityHeaders();
    headers.Accept = "application/json";
    headers["Accept-Encoding"] = "gzip";
    if (payload !== null) {
      headers["Content-Type"] = "application/json";
      headers["Content-Length"] = String(Buffer.byteLength(payload, "utf8"));
    }

    const runAttempt = (retried) =>
      new Promise((resolve, reject) => {
        let settled = false;
        let responseStarted = false;
        const finishResolve = (val) => {
          if (!settled) {
            settled = true;
            resolve(val);
          }
        };
        const finishReject = (err) => {
          if (!settled) {
            settled = true;
            reject(err);
          }
        };

        const timeout = timeoutMs > MAX_TIMER_MS ? 0 : timeoutMs;
        const req = mod.request(url, { method, headers, timeout, agent }, (res) => {
          responseStarted = true;
          readHttpResponseText(res, {
            method,
            routePath,
            onError: finishReject,
            onComplete: (raw) => {
              const status = res.statusCode ?? 0;
              if (opts.expectedStatus === undefined ? status < 200 || status >= 300 : status !== opts.expectedStatus) {
                finishReject(new PostboxHttpError(status, raw.trim() || res.statusMessage || "request failed"));
                return;
              }
              if (raw.length === 0) {
                finishResolve(null);
                return;
              }
              try {
                finishResolve(JSON.parse(raw));
              } catch (err) {
                finishReject(new PostboxHttpError(status, `invalid JSON response: ${err.message}`));
              }
            },
          });
        });

        req.on("timeout", () => {
          req.destroy(new Error(`HTTP ${method} ${routePath} timed out after ${timeoutMs} ms`));
        });
        const isSafeRetryMethod = method === "GET" || method === "HEAD" || method === "OPTIONS";
        req.on("error", (err) => {
          if (
            !settled &&
            !retried &&
            !responseStarted &&
            req.reusedSocket === true &&
            (isSafeRetryMethod || !req.writableFinished) &&
            REUSED_SOCKET_RESET_CODES.has(err?.code)
          ) {
            settled = true;
            runAttempt(true).then(resolve, reject);
            return;
          }
          finishReject(err);
        });
        if (payload !== null) {
          req.write(payload);
        }
        req.end();
      });

    return runAttempt(false);
  }
}
