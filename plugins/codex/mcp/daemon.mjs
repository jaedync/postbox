import { execFileSync, spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import https from "node:https";
import os from "node:os";
import path from "node:path";
import zlib from "node:zlib";

const DEFAULT_LOCAL_ADDR = "127.0.0.1:7740";
const DEFAULT_HEALTH_TIMEOUT_MS = 1_500;
const DEFAULT_START_TIMEOUT_MS = 10_000;
const DEFAULT_HTTP_TIMEOUT_MS = 15_000;
const MAX_JSON_RESPONSE_BYTES = 16 * 1024 * 1024;
const KEEP_ALIVE_TIMEOUT_MS = 45_000;
const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "::1", "[::1]"]);
const REUSED_SOCKET_RESET_CODES = new Set(["ECONNRESET", "EPIPE", "ERR_SOCKET_CLOSED"]);

// Dedicated keep-alive agents (> 20s heartbeat, below reverse-proxy idle timeout)
// so consecutive tool calls and heartbeats reuse warm TCP/TLS sockets instead of
// Node's 5s globalAgent timeout.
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
const MAX_DISPLAY_NAME_LEN = 36;
const MAX_MODEL_LEN = 128;
const MAX_HARNESS_LEN = 32;
const RESERVED_DISPLAY_NAMES = new Set([
  "owner",
  "you",
  "human",
  "admin",
  "system",
  "postbox",
  "all",
  "any",
  "everyone",
  "anonymous",
  "unknown",
]);

/**
 * Create the initial closed daemon lifecycle state.
 * States: Idle | Resolving | RemoteReady | Bootstrapping | Starting | LocalReady | Failed
 */
export function createDaemonState() {
  return Object.freeze({ kind: "Idle" });
}

/**
 * Single pure transition function for the daemon connection lifecycle.
 *
 * @param {{ kind: string }} state
 * @param {{ type: string, [key: string]: unknown }} event
 */
export function transitionDaemonState(state, event) {
  if (!state || typeof state !== "object" || !event || typeof event !== "object") {
    return state;
  }

  switch (event.type) {
    case "RESOLVE":
      if (state.kind === "Idle" || state.kind === "Failed") {
        return Object.freeze({ kind: "Resolving" });
      }
      return state;

    case "REMOTE_CONNECTED":
      if (state.kind === "Resolving") {
        return Object.freeze({
          kind: "RemoteReady",
          serverUrl: String(event.serverUrl),
          hasToken: Boolean(event.hasToken),
        });
      }
      return state;

    case "START_BOOTSTRAP":
      if (state.kind === "Resolving") {
        return Object.freeze({
          kind: "Bootstrapping",
          dataDir: String(event.dataDir),
          serverUrl: String(event.serverUrl),
        });
      }
      return state;

    case "SPAWN_LOCAL":
      if (state.kind === "Resolving" || state.kind === "Bootstrapping") {
        return Object.freeze({
          kind: "Starting",
          dataDir: String(event.dataDir),
          serverUrl: String(event.serverUrl),
          pid: typeof event.pid === "number" ? event.pid : null,
        });
      }
      return state;

    case "LOCAL_HEALTHY":
      if (
        state.kind === "Resolving" ||
        state.kind === "Bootstrapping" ||
        state.kind === "Starting"
      ) {
        return Object.freeze({
          kind: "LocalReady",
          dataDir: String(event.dataDir),
          serverUrl: String(event.serverUrl),
          pid: typeof event.pid === "number" ? event.pid : null,
          spawned: Boolean(event.spawned),
        });
      }
      return state;

    case "FAIL":
      return Object.freeze({
        kind: "Failed",
        code: String(event.code ?? "daemon_error"),
        message: String(event.message ?? "Postbox connection failed"),
      });

    default:
      return state;
  }
}

function nonEmpty(val) {
  return typeof val === "string" && val.trim().length > 0 ? val.trim() : null;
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
 * Return true if `urlStr` points to a remote (HTTPS or non-loopback) Postbox hub.
 * @param {string} urlStr
 */
export function isRemoteUrl(urlStr) {
  try {
    const parsed = new URL(urlStr);
    if (parsed.protocol === "https:") {
      return true;
    }
    return !LOOPBACK_HOSTS.has(parsed.hostname.toLowerCase());
  } catch {
    return false;
  }
}

function loopbackAddrFromUrl(urlStr) {
  if (typeof urlStr !== "string" || !urlStr.trim()) return null;
  try {
    const parsed = new URL(urlStr.trim());
    if (parsed.protocol !== "http:") return null;
    const host = parsed.hostname.toLowerCase();
    if (host !== "127.0.0.1" && host !== "localhost") return null;
    if (parsed.pathname && parsed.pathname !== "/") return null;
    const normalizedHost = host === "localhost" ? "127.0.0.1" : host;
    const port = Number(parsed.port || "80");
    if (!Number.isInteger(port) || port < 1 || port > 65535) return null;
    return `${normalizedHost}:${port}`;
  } catch {
    return null;
  }
}

function parseLocalAddr(rawAddr) {
  const addr = nonEmpty(rawAddr) ?? DEFAULT_LOCAL_ADDR;
  let parsed;
  try {
    parsed = new URL(`http://${addr}`);
  } catch {
    throw new Error(`Invalid local Postbox address: ${addr}`);
  }
  if (
    parsed.username ||
    parsed.password ||
    (parsed.pathname && parsed.pathname !== "/") ||
    parsed.search ||
    parsed.hash
  ) {
    throw new Error(`Invalid local Postbox address: ${addr}`);
  }
  const host = parsed.hostname.toLowerCase();
  if (host !== "127.0.0.1" && host !== "localhost") {
    throw new Error(
      `Auto-hosted local daemon binds IPv4 loopback only (127.0.0.1 or localhost), got host: ${host}`,
    );
  }
  const normalizedHost = host === "localhost" ? "127.0.0.1" : host;
  const colonIdx = addr.lastIndexOf(":");
  const hasExplicitPort = colonIdx !== -1 && colonIdx > addr.lastIndexOf("]");
  const rawPort = hasExplicitPort ? addr.slice(colonIdx + 1) : "";
  if (hasExplicitPort && !/^\d+$/.test(rawPort)) {
    throw new Error(`Invalid local Postbox port in address: ${addr}`);
  }
  const port = hasExplicitPort ? Number(rawPort) : 7740;
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error(`Invalid local Postbox port in address: ${addr}`);
  }
  return {
    host,
    normalizedHost,
    port,
    addr: `${normalizedHost}:${port}`,
    rawUrl: `http://${host}:${port}`,
  };
}

/**
 * Validate and normalize a local loopback `host:port` bind address.
 * @param {string} rawAddr
 */
export function validateLocalAddr(rawAddr) {
  return parseLocalAddr(rawAddr).addr;
}

export function defaultDataDir({ env = process.env, homedir = os.homedir() } = {}) {
  const xdg = nonEmpty(env.XDG_DATA_HOME);
  if (xdg) {
    return path.join(xdg, "postbox");
  }
  return path.join(homedir, ".local", "share", "postbox");
}

export function credentialSearchPaths({ env = process.env, homedir = os.homedir() } = {}) {
  const candidates = [];
  const xdg = nonEmpty(env.XDG_DATA_HOME);
  if (xdg) {
    candidates.push(path.join(xdg, "postbox", "credentials.json"));
  }
  candidates.push(path.join(homedir, ".local", "share", "postbox", "credentials.json"));
  candidates.push(path.join(homedir, ".config", "postbox", "credentials.json"));

  const seen = new Set();
  const unique = [];
  for (const p of candidates) {
    const resolved = path.resolve(p);
    if (!seen.has(resolved)) {
      seen.add(resolved);
      unique.push(p);
    }
  }
  return unique;
}

const MAX_CREDENTIALS_FILE_BYTES = 64 * 1024;

function stripTrailingSlashes(dirPath) {
  if (typeof dirPath !== "string" || dirPath.length <= 1) {
    return dirPath;
  }
  if (process.platform === "win32") {
    return dirPath.replace(/[\\/]+$/, "") || dirPath[0];
  }
  return dirPath.replace(/\/+$/, "") || "/";
}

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

function ensurePrivateDirSync(dir) {
  const normalized = stripTrailingSlashes(dir);
  let preStat = null;
  try {
    preStat = fs.lstatSync(normalized);
  } catch (err) {
    if (!err || err.code !== "ENOENT") {
      throw err;
    }
  }
  if (preStat) {
    if (preStat.isSymbolicLink()) {
      throw new Error(`Refusing symlink data directory ${normalized}`);
    }
    if (!preStat.isDirectory()) {
      throw new Error(`${normalized} exists and is not a directory`);
    }
  } else {
    const parent = path.dirname(normalized);
    if (parent && parent !== normalized) {
      fs.mkdirSync(parent, { recursive: true });
    }
    try {
      fs.mkdirSync(normalized, { mode: 0o700 });
    } catch (err) {
      if (!err || err.code !== "EEXIST") {
        throw err;
      }
    }
  }

  if (process.platform === "win32") {
    return;
  }

  const dirFlags =
    fs.constants.O_RDONLY |
    (fs.constants.O_DIRECTORY ?? 0) |
    (fs.constants.O_NOFOLLOW ?? 0) |
    (fs.constants.O_CLOEXEC ?? 0);

  let fd;
  try {
    fd = fs.openSync(normalized, dirFlags);
  } catch (err) {
    if (err && (err.code === "ELOOP" || err.code === "EMLINK")) {
      throw new Error(`Refusing symlink data directory ${normalized}`);
    }
    if (err && err.code === "ENOTDIR") {
      try {
        if (fs.lstatSync(normalized).isSymbolicLink()) {
          throw new Error(`Refusing symlink data directory ${normalized}`);
        }
      } catch (statErr) {
        if (statErr?.message?.startsWith("Refusing symlink")) {
          throw statErr;
        }
      }
    }
    throw err;
  }

  try {
    const dirStat = fs.fstatSync(fd);
    if (!dirStat.isDirectory()) {
      throw new Error(`${normalized} is not a directory`);
    }
    const expectedUid = currentUnixUid();
    const isSharedSticky = (dirStat.mode & 0o1002) === 0o1002;
    if (isSharedSticky || (expectedUid !== null && dirStat.uid !== expectedUid)) {
      throw new Error(
        `Refusing data directory ${normalized} owned by uid ${dirStat.uid} (expected uid ${expectedUid})`,
      );
    }
    if ((dirStat.mode & 0o077) !== 0) {
      fs.fchmodSync(fd, 0o700);
    }
  } finally {
    fs.closeSync(fd);
  }
}

function readPrivateCredentialsFile(filePath, warn) {
  if (process.platform === "win32") {
    let stat;
    try {
      stat = fs.lstatSync(filePath);
    } catch (err) {
      if (err && err.code === "ENOENT") return null;
      warn(`cannot stat credentials file ${filePath}: ${err.message}`);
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
    const fd = fs.openSync(filePath, "r");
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
    if (err && err.code === "ENOENT") return null;
    if (err && (err.code === "ELOOP" || err.code === "EMLINK")) {
      throw new Error(
        `Refusing symlink credentials file ${filePath}. Replace it with a regular 0600 file.`,
      );
    }
    if (err && err.code === "ENXIO") {
      throw new Error(`Refusing non-regular credentials file ${filePath}.`);
    }
    warn(`cannot open credentials file ${filePath}: ${err.message}`);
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

export function loadSavedCredentials({
  env = process.env,
  homedir = os.homedir(),
  credentialsPath = null,
  onWarning = null,
} = {}) {
  const warn = (msg) => {
    if (typeof onWarning === "function") {
      onWarning(msg);
    } else {
      process.stderr.write(`[postbox-mcp] warning: ${msg}\n`);
    }
  };
  const candidates = nonEmpty(credentialsPath)
    ? [nonEmpty(credentialsPath)]
    : credentialSearchPaths({ env, homedir });

  for (const filePath of candidates) {
    const raw = readPrivateCredentialsFile(filePath, warn);
    if (raw === null) continue;

    let parsed;
    try {
      parsed = JSON.parse(raw);
    } catch {
      warn(`ignoring invalid JSON in credentials file ${filePath}`);
      continue;
    }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      continue;
    }

    const server = nonEmpty(parsed.server)?.replace(/\/+$/, "") ?? null;
    const token = nonEmpty(parsed.token);
    const scope = nonEmpty(parsed.scope);
    if (!server && !token) continue;

    return Object.freeze({ server, token, scope, path: filePath });
  }
  return null;
}

export function writeCredentialsAtomic(filePath, { server, token, scope = "agent" }) {
  const dir = stripTrailingSlashes(path.dirname(filePath));
  ensurePrivateDirSync(dir);
  try {
    if (fs.lstatSync(filePath).isSymbolicLink()) {
      throw new Error(`Refusing symlink credentials file ${filePath}`);
    }
  } catch (err) {
    if (!err || err.code !== "ENOENT") {
      throw err;
    }
  }
  const tmpPath = path.join(
    dir,
    `.credentials.${process.pid}.${crypto.randomBytes(6).toString("hex")}.tmp`,
  );
  const payload = `${JSON.stringify({ server: server.replace(/\/+$/, ""), token, scope }, null, 2)}\n`;
  let fd = null;
  try {
    const createFlags =
      fs.constants.O_WRONLY |
      fs.constants.O_CREAT |
      fs.constants.O_EXCL |
      (fs.constants.O_NOFOLLOW ?? 0) |
      (fs.constants.O_CLOEXEC ?? 0);
    fd = fs.openSync(tmpPath, createFlags, 0o600);
    fs.writeFileSync(fd, payload, "utf8");
    if (process.platform !== "win32") {
      fs.fchmodSync(fd, 0o600);
    }
    fs.closeSync(fd);
    fd = null;
    fs.renameSync(tmpPath, filePath);
  } catch (err) {
    if (fd !== null) {
      try {
        fs.closeSync(fd);
      } catch (closeErr) {
        process.stderr.write(
          `[postbox-mcp] failed to close temp credentials fd ${tmpPath}: ${closeErr?.message ?? closeErr}\n`,
        );
      }
    }
    try {
      fs.unlinkSync(tmpPath);
    } catch (cleanupErr) {
      if (cleanupErr?.code !== "ENOENT") {
        process.stderr.write(
          `[postbox-mcp] failed to remove temp credentials file ${tmpPath}: ${cleanupErr?.message ?? cleanupErr}\n`,
        );
      }
    }
    throw err;
  }
}

function isExecutableFile(filePath) {
  try {
    const stat = fs.statSync(filePath);
    if (!stat.isFile()) return false;
    fs.accessSync(filePath, fs.constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

/**
 * Locate the `postbox` binary in priority order:
 * 1. Explicit `binPath` option
 * 2. `POSTBOX_BIN` env var
 * 3. `PATH` lookup
 * 4. `~/.local/bin/postbox`
 * 5. Repo `target/release/postbox` (and `CARGO_TARGET_DIR` release/debug fallbacks)
 */
export function locatePostboxBinary({
  binPath = null,
  env = process.env,
  homedir = os.homedir(),
  repoRoot = path.resolve(import.meta.dirname, "../../.."),
} = {}) {
  const explicit = nonEmpty(binPath) ?? nonEmpty(env.POSTBOX_BIN);
  if (explicit) {
    if (isExecutableFile(explicit)) {
      return explicit;
    }
    throw new Error(`Configured POSTBOX_BIN is not executable: ${explicit}`);
  }

  const pathDirs = (env.PATH ?? "").split(path.delimiter).filter(Boolean);
  for (const dir of pathDirs) {
    const candidate = path.join(dir, "postbox");
    if (isExecutableFile(candidate)) {
      return candidate;
    }
  }

  const fallbacks = [
    path.join(homedir, ".local", "bin", "postbox"),
    path.join(repoRoot, "target", "release", "postbox"),
  ];
  const cargoTarget = nonEmpty(env.CARGO_TARGET_DIR);
  if (cargoTarget) {
    fallbacks.push(path.join(cargoTarget, "release", "postbox"));
    fallbacks.push(path.join(cargoTarget, "debug", "postbox"));
  }

  for (const candidate of fallbacks) {
    if (isExecutableFile(candidate)) {
      return candidate;
    }
  }

  throw new Error(
    "Could not locate `postbox` binary. Install it to ~/.local/bin/postbox (scripts/install-local.sh) or set POSTBOX_BIN.",
  );
}

function sanitizePeerSegment(raw, maxLen = 24, fallback = "agent") {
  const cleaned = String(raw || "")
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, "-")
    .replace(/^[-._]+|[-._]+$/g, "")
    .slice(0, maxLen);
  return cleaned || fallback;
}

/**
 * Return true when `rawPath` points inside a plugin installation folder (not a user workspace).
 * @param {unknown} rawPath
 */
export function isPluginInstallDir(rawPath) {
  if (typeof rawPath !== "string" || !rawPath.trim()) return false;
  const norm = rawPath.replace(/\\/g, "/").replace(/\/+$/, "").toLowerCase();
  return (
    norm.includes("/.gemini/config/plugins/") ||
    norm.includes("/.claude/plugins/") ||
    norm.includes("/.codex/postbox-mcp") ||
    norm.endsWith("/plugins/postbox")
  );
}

/**
 * Sanitize a model identifier string: strips control characters, trims whitespace, max 128 chars.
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

function mapClientNameToHarness(rawClient) {
  const text = nonEmpty(rawClient);
  if (!text) return null;
  const lower = text.toLowerCase();
  if (
    lower.includes("antigravity") ||
    lower === "agy" ||
    lower.startsWith("agy-") ||
    lower.startsWith("agy_")
  ) {
    return "antigravity";
  }
  if (lower.includes("claude")) {
    return "claude-code";
  }
  if (lower.includes("codex")) {
    return "codex";
  }
  return sanitizeHarnessName(text);
}

/**
 * Detect the active agent harness slug in priority order:
 * 1. Explicit `POSTBOX_HARNESS` env
 * 2. MCP `initialize` `clientInfo.name` mapped cleanly (`antigravity`, `claude-code`, `codex`, ...)
 * 3. `POSTBOX_CLIENT_NAME` env
 * 4. Runtime env markers (`CLAUDE_CODE`, `CODEX_HOME`, `ANTIGRAVITY`, ...)
 * 5. Fallback `"mcp"`
 *
 * @param {{ env?: NodeJS.ProcessEnv, clientName?: string | null }} [opts]
 */
export function detectHarness({ env = process.env, clientName = null } = {}) {
  const safeEnv = env ?? {};
  const explicit = sanitizeHarnessName(safeEnv.POSTBOX_HARNESS);
  if (explicit) return explicit;

  const fromClient = mapClientNameToHarness(clientName);
  if (fromClient) return fromClient;

  const fromClientEnv = mapClientNameToHarness(safeEnv.POSTBOX_CLIENT_NAME);
  if (fromClientEnv) return fromClientEnv;

  if (
    nonEmpty(safeEnv.CLAUDE_CODE) ||
    nonEmpty(safeEnv.CLAUDECODE) ||
    nonEmpty(safeEnv.CLAUDE_CODE_ENTRYPOINT) ||
    nonEmpty(safeEnv.CLAUDE_SESSION_NAME)
  ) {
    return "claude-code";
  }
  if (
    nonEmpty(safeEnv.CODEX_HOME) ||
    nonEmpty(safeEnv.CODEX_MODEL) ||
    nonEmpty(safeEnv.CODEX_SANDBOX) ||
    nonEmpty(safeEnv.CODEX_CI)
  ) {
    return "codex";
  }
  if (
    nonEmpty(safeEnv.ANTIGRAVITY) ||
    nonEmpty(safeEnv.AGY_CONVERSATION_TITLE) ||
    nonEmpty(safeEnv.AGY_SESSION_NAME) ||
    nonEmpty(safeEnv.AGY_CLI_DISABLE_AUTO_UPDATE)
  ) {
    return "antigravity";
  }
  return "mcp";
}

const MAX_MODEL_CONFIG_BYTES = 256 * 1024;
const MAX_MODEL_CACHE_ENTRIES = 64;
const modelConfigCache = new Map();

function readCachedModelConfig(filePath, parser, maxBytes = MAX_MODEL_CONFIG_BYTES) {
  try {
    const st = fs.statSync(filePath);
    if (!st.isFile() || st.size <= 0 || st.size > maxBytes) {
      modelConfigCache.delete(filePath);
      return null;
    }
    const cached = modelConfigCache.get(filePath);
    if (cached && cached.mtimeMs === st.mtimeMs && cached.size === st.size) {
      return cached.value;
    }
    const raw = fs.readFileSync(filePath, "utf8");
    const value = parser(raw);
    if (modelConfigCache.size >= MAX_MODEL_CACHE_ENTRIES) {
      const oldestKey = modelConfigCache.keys().next().value;
      if (oldestKey !== undefined) modelConfigCache.delete(oldestKey);
    }
    modelConfigCache.set(filePath, { mtimeMs: st.mtimeMs, size: st.size, value });
    return value;
  } catch {
    modelConfigCache.delete(filePath);
    return null;
  }
}

function readClaudeSettingsModel(homedir) {
  if (!nonEmpty(homedir)) return null;
  const filePath = path.join(homedir, ".claude", "settings.json");
  return readCachedModelConfig(filePath, (raw) => {
    try {
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed === "object" && typeof parsed.model === "string") {
        return sanitizeModelName(parsed.model);
      }
    } catch (err) {
      if (!(err instanceof SyntaxError)) {
        process.stderr.write(`[postbox] failed to read Claude settings model: ${err?.message ?? err}\n`);
      }
    }
    return null;
  });
}

function readCodexConfigModel({ env, homedir }) {
  const codexHome = nonEmpty(env?.CODEX_HOME) ?? (nonEmpty(homedir) ? path.join(homedir, ".codex") : null);
  if (!codexHome) return null;
  const filePath = path.join(codexHome, "config.toml");
  return readCachedModelConfig(filePath, (raw) => {
    for (const line of raw.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith("#")) continue;
      if (trimmed.startsWith("[")) break;
      const match = trimmed.match(/^model\s*=\s*(?:"([^"\r\n]+)"|'([^'\r\n]+)')\s*(?:#.*)?$/);
      if (match) {
        return sanitizeModelName(match[1] ?? match[2]);
      }
    }
    return null;
  });
}

/**
 * Detect the active model identifier without ever reading secret/token/auth files.
 * Priority:
 * 1. Env vars: `POSTBOX_MODEL`, `ANTHROPIC_MODEL`, `CLAUDE_MODEL`, `GEMINI_MODEL`, `CODEX_MODEL`, `OPENAI_MODEL`
 * 2. Harness-scoped user config (`~/.claude/settings.json` `.model` or `~/.codex/config.toml` `model = "..."`)
 * 3. MCP `initialize` `clientInfo` metadata (`clientInfo.model` / `clientInfo.metadata.model`)
 *
 * @param {{ env?: NodeJS.ProcessEnv, homedir?: string, clientInfo?: Record<string, unknown> | null, harness?: string | null }} [opts]
 */
export function detectModel({
  env = process.env,
  homedir = os.homedir(),
  clientInfo = null,
  harness = null,
} = {}) {
  const safeEnv = env ?? {};
  for (const key of [
    "POSTBOX_MODEL",
    "ANTHROPIC_MODEL",
    "CLAUDE_MODEL",
    "GEMINI_MODEL",
    "CODEX_MODEL",
    "OPENAI_MODEL",
  ]) {
    const clean = sanitizeModelName(safeEnv[key]);
    if (clean) return clean;
  }

  const resolvedHarness =
    sanitizeHarnessName(harness) ??
    detectHarness({ env: safeEnv, clientName: typeof clientInfo?.name === "string" ? clientInfo.name : null });

  if (resolvedHarness === "claude-code") {
    const fromClaude = readClaudeSettingsModel(homedir);
    if (fromClaude) return fromClaude;
  } else if (resolvedHarness === "codex") {
    const fromCodex = readCodexConfigModel({ env: safeEnv, homedir });
    if (fromCodex) return fromCodex;
  }

  if (clientInfo && typeof clientInfo === "object") {
    const direct = sanitizeModelName(clientInfo.model);
    if (direct) return direct;
    if (clientInfo.metadata && typeof clientInfo.metadata === "object") {
      const metaModel = sanitizeModelName(clientInfo.metadata.model);
      if (metaModel) return metaModel;
    }
  }

  return null;
}

/**
 * Sanitize a candidate session display name to a readable lowercase ASCII slug (`1..=36` chars).
 * Rejects empty, generic (`.`, `..`, `~`), punctuation-only, and reserved names.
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
  if (RESERVED_DISPLAY_NAMES.has(slug)) {
    return null;
  }
  return slug;
}

function shortClientDisplayName(rawClient) {
  const text = nonEmpty(rawClient);
  if (!text) return null;
  const lower = text.toLowerCase();
  if (lower.includes("antigravity") || lower === "agy") {
    return "agy";
  }
  if (lower.includes("claude")) {
    return "claude-code";
  }
  if (lower.includes("codex")) {
    return "codex";
  }
  return sanitizeDisplayName(text);
}

/**
 * Derive a human-readable session display name in priority order:
 * 1. `env.POSTBOX_NAME`
 * 2. `env.AGY_CONVERSATION_TITLE` / `env.AGY_SESSION_NAME` / `env.CLAUDE_SESSION_NAME` /
 *    `env.HERDR_TAB_NAME` / `env.HERDR_SESSION_NAME`
 * 3. Project / worktree directory basename (`path.basename(cwd)` when `cwd !== homedir`)
 * 4. Short client name (`agy` / `claude-code`) as last fallback
 */
export function deriveSessionDisplayName({
  env = process.env,
  cwd = undefined,
  clientName = null,
  homedir = os.homedir(),
} = {}) {
  const safeEnv = env ?? {};
  const candidates = [
    safeEnv.POSTBOX_NAME,
    safeEnv.AGY_CONVERSATION_TITLE,
    safeEnv.AGY_SESSION_NAME,
    safeEnv.CLAUDE_SESSION_NAME,
    safeEnv.HERDR_TAB_NAME,
    safeEnv.HERDR_SESSION_NAME,
  ];
  for (const candidate of candidates) {
    const clean = sanitizeDisplayName(candidate);
    if (clean) return clean;
  }

  const rawCwd = cwd === undefined ? process.cwd() : nonEmpty(cwd);
  if (rawCwd && rawCwd !== "." && rawCwd !== ".." && rawCwd !== "~") {
    const normalizedHome = nonEmpty(homedir) ? path.resolve(homedir) : null;
    const resolvedCwd = path.resolve(rawCwd);
    if (!isPluginInstallDir(resolvedCwd) && (!normalizedHome || resolvedCwd !== normalizedHome)) {
      const baseSlug = sanitizeDisplayName(path.basename(resolvedCwd));
      const homeBaseSlug = normalizedHome ? sanitizeDisplayName(path.basename(normalizedHome)) : null;
      if (baseSlug && baseSlug !== homeBaseSlug) {
        return baseSlug;
      }
    }
  }

  return shortClientDisplayName(clientName ?? safeEnv.POSTBOX_CLIENT_NAME);
}

/**
 * Derive a unique per-session peer address (`name@host`) so concurrent MCP sessions
 * sharing one machine token get distinct server handles, independent thread leases,
 * and live presence in the Peers view with zero manual env config.
 */
export function deriveSessionPeerAddress({
  env = process.env,
  cwd = process.cwd(),
  hostname = os.hostname(),
  clientName = null,
  randomHex = null,
} = {}) {
  const hostSlug = sanitizePeerSegment(hostname, 24, "local");
  const explicit = nonEmpty(env.POSTBOX_PEER) ?? nonEmpty(env.POSTBOX_PEER_NAME);
  if (explicit) {
    if (explicit.includes("@")) {
      const [n, m] = explicit.split("@", 2);
      return `${sanitizePeerSegment(n, 48, "mcp")}@${sanitizePeerSegment(m, 32, hostSlug)}`;
    }
    return `${sanitizePeerSegment(explicit, 48, "mcp")}@${hostSlug}`;
  }
  const rawClient = nonEmpty(clientName) ?? nonEmpty(env.POSTBOX_CLIENT_NAME) ?? "mcp";
  const shortClient =
    rawClient.toLowerCase().includes("antigravity")
      ? "agy"
      : rawClient.toLowerCase().includes("claude")
        ? "cc"
        : rawClient.toLowerCase().includes("codex")
          ? "codex"
          : sanitizePeerSegment(rawClient, 10, "mcp");
  const dirSlug = isPluginInstallDir(cwd)
    ? null
    : sanitizePeerSegment(path.basename(cwd || "."), 18, "work");
  const pane = nonEmpty(env.HERDR_PANE_ID);
  const rand = sanitizePeerSegment(randomHex ?? crypto.randomBytes(2).toString("hex"), 6, "0000");
  // Always include a per-process random suffix so two MCP processes sharing one Herdr pane never collide.
  const suffix = pane ? `${sanitizePeerSegment(pane, 12, "p0")}-${rand}` : rand;
  const peerBase = dirSlug ? `${shortClient}-${dirSlug}-${suffix}` : `${shortClient}-${suffix}`;
  return `${peerBase.slice(0, 56)}@${hostSlug}`;
}

/** Token and session identity for each HTTP request. */
export function identityHeaders({ token = null, peer = null, displayName = null, model = null, harness = null }) {
  /** @type {Record<string, string>} */
  const headers = {};
  if (token) {
    headers.Authorization = `Bearer ${token}`;
  }
  if (typeof peer === "string" && peer.trim().length > 0) {
    headers["X-Postbox-Peer"] = peer.trim();
  }
  const cleanDisplayName = sanitizeDisplayName(displayName);
  if (cleanDisplayName) {
    headers["X-Postbox-Name"] = cleanDisplayName;
  }
  const cleanModel = sanitizeModelName(model);
  if (cleanModel) {
    headers["X-Postbox-Model"] = cleanModel;
  }
  const cleanHarness = sanitizeHarnessName(harness);
  if (cleanHarness) {
    headers["X-Postbox-Harness"] = cleanHarness;
  }
  return headers;
}

/**
 * Perform an HTTP or HTTPS JSON request using Node built-in modules with warm keep-alive pooling.
 * Retries at most once ONLY on pre-response reused-socket resets (`req.reusedSocket === true`);
 * never retries HTTP 502/503 or non-reused sockets so non-idempotent POSTs cannot duplicate.
 * Never logs bearer tokens.
 */
export function httpJsonRequest({
  baseUrl,
  token = null,
  peer = null,
  displayName = null,
  model = null,
  harness = null,
  method = "GET",
  routePath,
  body = undefined,
  timeoutMs = DEFAULT_HTTP_TIMEOUT_MS,
  acceptStatuses = null,
  signal,
}) {
  const url = new URL(routePath, `${baseUrl.replace(/\/+$/, "")}/`);
  const isHttps = url.protocol === "https:";
  const mod = isHttps ? https : http;
  const agent = isHttps ? sharedHttpsAgent : sharedHttpAgent;
  const payload = body === undefined ? null : JSON.stringify(body);
  const headers = {
    ...identityHeaders({ token, peer, displayName, model, harness }),
    Accept: "application/json",
    "Accept-Encoding": "gzip",
  };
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

      const req = mod.request(url, { method, headers, timeout: timeoutMs, agent, signal }, (res) => {
        responseStarted = true;
        const status = res.statusCode ?? 0;
        const rawEnc = res.headers?.["content-encoding"];
        const encText = Array.isArray(rawEnc) ? rawEnc.join(",") : rawEnc;
        const encTokens =
          typeof encText === "string"
            ? encText
                .split(",")
                .map((part) => part.trim().toLowerCase())
                .filter(Boolean)
            : [];
        const gzip =
          method !== "HEAD" &&
          status !== 204 &&
          status !== 304 &&
          res.headers?.["content-length"] !== "0" &&
          encTokens.length === 1 &&
          (encTokens[0] === "gzip" || encTokens[0] === "x-gzip");
        let gunzip = null;
        let ended = false;
        let failed = false;
        let totalBytes = 0;
        const chunks = [];
        const failStream = (err) => {
          if (failed || ended) return;
          failed = true;
          if (gunzip) {
            gunzip.destroy();
            gunzip = null;
          }
          res.destroy();
          finishReject(err);
        };
        const finishStream = () => {
          if (failed || ended) return;
          ended = true;
          const raw = Buffer.concat(chunks, totalBytes).toString("utf8");
          let parsed = null;
          if (raw.length > 0) {
            try {
              parsed = JSON.parse(raw);
            } catch {
              parsed = null;
            }
          }
          const ok = acceptStatuses
            ? acceptStatuses.includes(status)
            : status >= 200 && status < 300;
          if (!ok) {
            const err = new Error(
              (parsed && (parsed.error || parsed.message)) ||
                raw.trim() ||
                `HTTP ${status} on ${method} ${routePath}`,
            );
            err.status = status;
            err.code = parsed?.code ?? `http_${status}`;
            err.body = parsed ?? raw;
            err.cycle = Array.isArray(parsed?.cycle) ? parsed.cycle : null;
            finishReject(err);
            return;
          }
          finishResolve({ status, data: parsed ?? (raw.length > 0 ? raw : null) });
        };
        const onDecodedChunk = (chunk) => {
          if (failed || ended) return;
          const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
          totalBytes += buf.length;
          if (totalBytes > MAX_JSON_RESPONSE_BYTES) {
            failStream(
              new Error(`HTTP ${method} ${routePath} response exceeded ${MAX_JSON_RESPONSE_BYTES} byte limit`),
            );
            return;
          }
          chunks.push(buf);
        };
        res.on("error", failStream);
        res.on("close", () => {
          if (!failed && !ended && !res.complete) {
            failStream(new Error(`HTTP ${method} ${routePath} response stream closed prematurely`));
          }
        });
        res.on("data", (chunk) => {
          if (failed || ended) return;
          const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
          if (buf.length === 0) return;
          if (gzip) {
            if (!gunzip) {
              gunzip = zlib.createGunzip();
              gunzip.on("error", failStream);
              gunzip.on("data", onDecodedChunk);
              gunzip.on("end", finishStream);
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
            finishStream();
          }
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

export async function checkHealthz(baseUrl, timeoutMs = DEFAULT_HEALTH_TIMEOUT_MS) {
  try {
    const resp = await httpJsonRequest({
      baseUrl,
      method: "GET",
      routePath: "/healthz",
      timeoutMs,
    });
    return { ok: resp.status === 200, status: resp.status, body: resp.data };
  } catch {
    return { ok: false, status: 0, body: null };
  }
}

function sanitizedChildEnv(env) {
  const clean = { ...env };
  delete clean.POSTBOX_TOKEN;
  return clean;
}

function bootstrapLocalCredentials({ binPath, dataDir, serverUrl, env }) {
  const baseArgs = [
    "--data-dir",
    dataDir,
    "token",
    "bootstrap",
    "--scope",
    "agent",
    "--principal",
    "local-agent",
    "--label",
    "local-mcp",
  ];
  const execOpts = {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    env: sanitizedChildEnv(env),
  };

  let stdout;
  try {
    stdout = execFileSync(binPath, baseArgs, execOpts);
  } catch (err) {
    const stderr = String(err?.stderr ?? "");
    throw new Error(`postbox token bootstrap failed: ${stderr.trim() || err.message}`);
  }

  let parsed;
  try {
    parsed = JSON.parse(stdout);
  } catch {
    throw new Error("postbox token bootstrap returned invalid JSON");
  }
  const token = nonEmpty(parsed?.token);
  if (!token) {
    throw new Error("postbox token bootstrap omitted token field");
  }
  const scope = nonEmpty(parsed?.scope);
  if (scope !== "agent") {
    throw new Error(
      `postbox token bootstrap returned unexpected scope ${JSON.stringify(scope)}; expected "agent"`,
    );
  }
  const credsPath = path.join(dataDir, "credentials.json");
  writeCredentialsAtomic(credsPath, { server: serverUrl, token, scope });
  return { token, scope, path: credsPath };
}

function readPidFile(pidFile) {
  try {
    const parsed = JSON.parse(fs.readFileSync(pidFile, "utf8"));
    return Number.isInteger(parsed?.pid) && parsed.pid > 0 ? parsed.pid : null;
  } catch {
    return null;
  }
}

function isProcessAlive(pid) {
  try {
    process.kill(pid, 0);
  } catch {
    return false;
  }
  if (process.platform === "linux") {
    try {
      const stat = fs.readFileSync(`/proc/${pid}/stat`, "utf8");
      const closeParen = stat.lastIndexOf(")");
      if (closeParen !== -1 && stat.slice(closeParen + 2, closeParen + 3) === "Z") {
        return false;
      }
    } catch (err) {
      if (err?.code === "ENOENT" || err?.code === "ESRCH") {
        return false;
      }
      return true;
    }
  }
  return true;
}

function writePidFileAtomic(pidFile, { pid, addr }) {
  const pidTmp = `${pidFile}.${process.pid}.${crypto.randomBytes(6).toString("hex")}.tmp`;
  const pidPayload = `${JSON.stringify({ pid, addr, started_at: Math.floor(Date.now() / 1000) })}\n`;
  try {
    fs.writeFileSync(pidTmp, pidPayload, { mode: 0o600, flag: "wx" });
    fs.renameSync(pidTmp, pidFile);
  } catch (err) {
    try {
      fs.unlinkSync(pidTmp);
    } catch (cleanupErr) {
      if (cleanupErr?.code !== "ENOENT") {
        process.stderr.write(
          `[postbox] failed to remove temp pid file ${pidTmp}: ${cleanupErr?.message ?? cleanupErr}\n`,
        );
      }
    }
    throw err;
  }
}

async function waitUntilHealthy(baseUrl, child, timeoutMs) {
  let exitInfo = null;
  const onExit = (code, signal) => {
    exitInfo = { code, signal };
  };
  child.once("exit", onExit);

  const deadline = Date.now() + timeoutMs;
  try {
    while (Date.now() < deadline) {
      const health = await checkHealthz(baseUrl, 800);
      if (health.ok) {
        const childAlive =
          exitInfo === null &&
          child.exitCode === null &&
          child.signalCode === null &&
          typeof child.pid === "number" &&
          isProcessAlive(child.pid);
        return { health, childAlive };
      }
      if (exitInfo) {
        // A concurrent starter may have won serve.lock and still be initializing.
        // Re-check /healthz briefly before reporting an early exit failure.
        const raceDeadline = Math.min(deadline, Date.now() + 1_500);
        while (Date.now() < raceDeadline) {
          const recheck = await checkHealthz(baseUrl, 800);
          if (recheck.ok) {
            return { health: recheck, childAlive: false };
          }
          await new Promise((r) => setTimeout(r, 50));
        }
        throw new Error(
          `Local postbox daemon exited early (code=${exitInfo.code}, signal=${exitInfo.signal})`,
        );
      }
      await new Promise((r) => setTimeout(r, 50));
    }
    throw new Error(`Local postbox daemon did not pass /healthz within ${timeoutMs} ms`);
  } finally {
    child.removeListener("exit", onExit);
  }
}

/**
 * Resolve a remote hub connection or auto-host a local Postbox daemon.
 *
 * - If `POSTBOX_URL`/`POSTBOX_SERVER` or a remote `credentials.json` is set, connects directly
 *   without ever spawning a local daemon.
 * - Otherwise, bootstraps `0600` credentials on first run, checks `/healthz`, spawns a detached
 *   local daemon with a PID file when not running, and waits until `/healthz` returns 200.
 */
export async function ensurePostboxConnection(options = {}) {
  const env = options.env ?? process.env;
  const homedir = options.homedir ?? os.homedir();
  const onWarning = options.onWarning;

  let state = transitionDaemonState(createDaemonState(), { type: "RESOLVE" });
  const explicitDataDir = nonEmpty(options.dataDir);
  const dataDir = stripTrailingSlashes(explicitDataDir ?? defaultDataDir({ env, homedir }));
  const localCredsPath = path.join(dataDir, "credentials.json");

  try {
    if (fs.lstatSync(dataDir).isSymbolicLink()) {
      throw new Error(`Refusing symlink data directory ${dataDir}`);
    }
  } catch (err) {
    if (!err || err.code !== "ENOENT") {
      throw err;
    }
  }

  // 1. Explicit remote/external server override (`POSTBOX_URL` / `POSTBOX_SERVER` or `options.serverUrl`).
  const explicitServer =
    nonEmpty(options.serverUrl) ?? nonEmpty(env.POSTBOX_URL) ?? nonEmpty(env.POSTBOX_SERVER);
  const explicitToken = nonEmpty(options.token) ?? nonEmpty(env.POSTBOX_TOKEN);

  const needsSavedCreds = !explicitServer || !explicitToken;
  const dataDirCreds =
    needsSavedCreds && explicitDataDir
      ? loadSavedCredentials({
          env,
          homedir,
          credentialsPath: localCredsPath,
          onWarning,
        })
      : null;
  const savedAny = needsSavedCreds
    ? (dataDirCreds ?? loadSavedCredentials({ env, homedir, onWarning }))
    : null;

  if (explicitServer) {
    const serverUrl = explicitServer.replace(/\/+$/, "");
    let token = explicitToken;
    if (!token) {
      if (savedAny?.token && savedAny.server && serversMatch(savedAny.server, serverUrl)) {
        token = savedAny.token;
      }
    }
    state = transitionDaemonState(state, {
      type: "REMOTE_CONNECTED",
      serverUrl,
      hasToken: Boolean(token),
    });
    return {
      mode: "remote",
      serverUrl,
      token,
      dataDir,
      spawned: false,
      pid: null,
      pidFile: null,
      state,
    };
  }

  // 2. Check saved credentials (including `<options.dataDir>/credentials.json`) for a remote hub.
  if (savedAny?.server && isRemoteUrl(savedAny.server)) {
    const token = explicitToken ?? savedAny.token ?? null;
    state = transitionDaemonState(state, {
      type: "REMOTE_CONNECTED",
      serverUrl: savedAny.server,
      hasToken: Boolean(token),
    });
    return {
      mode: "remote",
      serverUrl: savedAny.server,
      token,
      dataDir,
      spawned: false,
      pid: null,
      pidFile: null,
      state,
    };
  }

  // 3. Auto-hosted local mode (zero manual setup).
  ensurePrivateDirSync(dataDir);

  const localCreds =
    dataDirCreds ??
    loadSavedCredentials({
      env,
      homedir,
      credentialsPath: localCredsPath,
      onWarning,
    });
  const explicitLocalAddr = nonEmpty(options.localAddr) ?? nonEmpty(env.POSTBOX_LOCAL_ADDR);
  const savedLoopbackCreds = localCreds ?? (!explicitDataDir ? savedAny : null);
  const savedLoopbackAddr = loopbackAddrFromUrl(savedLoopbackCreds?.server);
  const usedSavedLoopbackAddr = !explicitLocalAddr && Boolean(savedLoopbackAddr);
  const parsedLocal = parseLocalAddr(
    explicitLocalAddr ?? savedLoopbackAddr ?? DEFAULT_LOCAL_ADDR,
  );
  const localAddr = parsedLocal.addr;
  const localServerUrl = `http://${localAddr}`;

  const savedMatchesLocal = (creds) => {
    if (!creds?.token || !creds.server) return false;
    if (serversMatch(creds.server, localServerUrl)) return true;
    if (explicitLocalAddr && serversMatch(creds.server, parsedLocal.rawUrl)) return true;
    if (usedSavedLoopbackAddr && creds === savedLoopbackCreds) return true;
    return false;
  };

  let matchedLocalCreds = savedMatchesLocal(localCreds)
    ? localCreds
    : savedMatchesLocal(savedLoopbackCreds)
      ? savedLoopbackCreds
      : null;
  const hasMismatchedSavedCreds = Boolean(savedLoopbackCreds?.token) && !matchedLocalCreds;

  let binPath = null;
  const resolveBin = () => {
    if (!binPath) {
      binPath = locatePostboxBinary({ binPath: options.binPath, env, homedir });
    }
    return binPath;
  };

  const pidFile = path.join(dataDir, "postbox.pid");

  const existingHealth = await checkHealthz(localServerUrl);
  if (existingHealth.ok) {
    let token = explicitToken ?? matchedLocalCreds?.token ?? null;
    if (!token && !hasMismatchedSavedCreds) {
      state = transitionDaemonState(state, {
        type: "START_BOOTSTRAP",
        dataDir,
        serverUrl: localServerUrl,
      });
      matchedLocalCreds = bootstrapLocalCredentials({
        binPath: resolveBin(),
        dataDir,
        serverUrl: localServerUrl,
        env,
      });
      token = matchedLocalCreds.token;
    }
    const existingPid = readPidFile(pidFile);
    state = transitionDaemonState(state, {
      type: "LOCAL_HEALTHY",
      dataDir,
      serverUrl: localServerUrl,
      pid: existingPid,
      spawned: false,
    });
    return {
      mode: "local",
      serverUrl: localServerUrl,
      token,
      dataDir,
      spawned: false,
      pid: existingPid,
      pidFile,
      state,
    };
  }

  // A successful preflight does not guarantee the daemon is still running.
  if (options.allowSpawn === false) {
    throw Object.assign(new Error("the local Postbox daemon is not running"), { code: "ECONNREFUSED" });
  }

  let token = explicitToken ?? matchedLocalCreds?.token ?? null;
  if (!token && !localCreds) {
    state = transitionDaemonState(state, {
      type: "START_BOOTSTRAP",
      dataDir,
      serverUrl: localServerUrl,
    });
    matchedLocalCreds = bootstrapLocalCredentials({
      binPath: resolveBin(),
      dataDir,
      serverUrl: localServerUrl,
      env,
    });
    token = matchedLocalCreds.token;
  }

  const binary = resolveBin();
  const logPath = path.join(dataDir, "postbox.log");
  const logFlags =
    process.platform === "win32"
      ? "a"
      : fs.constants.O_WRONLY |
        fs.constants.O_CREAT |
        fs.constants.O_APPEND |
        (fs.constants.O_NOFOLLOW ?? 0) |
        (fs.constants.O_CLOEXEC ?? 0);
  const logFd = fs.openSync(logPath, logFlags, 0o600);
  let child;
  try {
    child = spawn(binary, ["--data-dir", dataDir, "serve", "--local", "--addr", localAddr], {
      detached: true,
      stdio: ["ignore", logFd, logFd],
      env: sanitizedChildEnv(env),
    });
  } finally {
    fs.closeSync(logFd);
  }

  state = transitionDaemonState(state, {
    type: "SPAWN_LOCAL",
    dataDir,
    serverUrl: localServerUrl,
    pid: child.pid ?? null,
  });

  const startTimeoutMs =
    typeof options.startTimeoutMs === "number" && options.startTimeoutMs > 0
      ? options.startTimeoutMs
      : DEFAULT_START_TIMEOUT_MS;

  const { childAlive } = await waitUntilHealthy(localServerUrl, child, startTimeoutMs);
  if (childAlive && child.pid) {
    writePidFileAtomic(pidFile, { pid: child.pid, addr: localAddr });
    child.unref();
    state = transitionDaemonState(state, {
      type: "LOCAL_HEALTHY",
      dataDir,
      serverUrl: localServerUrl,
      pid: child.pid,
      spawned: true,
    });
    return {
      mode: "local",
      serverUrl: localServerUrl,
      token,
      dataDir,
      spawned: true,
      pid: child.pid,
      pidFile,
      state,
    };
  }

  const winnerPid = readPidFile(pidFile);
  state = transitionDaemonState(state, {
    type: "LOCAL_HEALTHY",
    dataDir,
    serverUrl: localServerUrl,
    pid: winnerPid,
    spawned: false,
  });

  return {
    mode: "local",
    serverUrl: localServerUrl,
    token,
    dataDir,
    spawned: false,
    pid: winnerPid,
    pidFile,
    state,
  };
}

/**
 * Stop a locally managed Postbox daemon using its PID file and wait for exit.
 * @param {string} dataDir
 * @param {number} [timeoutMs]
 */
export async function stopManagedDaemon(dataDir, timeoutMs = 3_000) {
  const pidFile = path.join(dataDir, "postbox.pid");
  const pid = readPidFile(pidFile);
  if (!pid) {
    return false;
  }

  if (isProcessAlive(pid)) {
    try {
      process.kill(pid, "SIGTERM");
    } catch (err) {
      if (err?.code !== "ESRCH") {
        throw err;
      }
    }
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline && isProcessAlive(pid)) {
      await new Promise((r) => setTimeout(r, 30));
    }
    if (isProcessAlive(pid)) {
      try {
        process.kill(pid, "SIGKILL");
      } catch (err) {
        if (err?.code !== "ESRCH") {
          throw err;
        }
      }
    }
  }

  try {
    fs.unlinkSync(pidFile);
  } catch (err) {
    if (err?.code !== "ENOENT") {
      throw err;
    }
  }
  return true;
}
