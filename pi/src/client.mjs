import { EventEmitter } from "node:events";
import http from "node:http";
import https from "node:https";
import net from "node:net";
import os from "node:os";
import path from "node:path";

import { DEFAULT_BACKOFF, createConnectionState, transition } from "./connection.mjs";

const DEFAULT_BASE_URL = "http://127.0.0.1:7740";
const DEFAULT_REQUEST_TIMEOUT_MS = 10_000;
const MAX_IDLE_UNIX_SOCKETS = 4;

export class PostboxRpcError extends Error {
  /**
   * @param {string} code
   * @param {string} message
   */
  constructor(code, message) {
    super(`Postbox RPC error (${code}): ${message}`);
    this.name = "PostboxRpcError";
    this.code = code;
  }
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
 */
export function defaultSocketPath() {
  if (process.env.POSTBOX_SOCKET) {
    return process.env.POSTBOX_SOCKET;
  }
  if (process.env.XDG_DATA_HOME) {
    return path.join(process.env.XDG_DATA_HOME, "postbox", "local.sock");
  }
  return path.join(os.homedir(), ".local", "share", "postbox", "local.sock");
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
 * `{ kind: "thread", thread_id } | { kind: "artifact", artifact_id } | { kind: "ask", ask_id } | { kind: "peer", peer } | { kind: "all" }`.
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
  if (raw.kind === "thread" && typeof raw.thread_id === "string" && raw.thread_id.trim()) {
    return Object.freeze({ kind: "thread", thread_id: raw.thread_id.trim() });
  }
  if (raw.kind === "artifact" && typeof raw.artifact_id === "string" && raw.artifact_id.trim()) {
    return Object.freeze({ kind: "artifact", artifact_id: raw.artifact_id.trim() });
  }
  if (raw.kind === "ask" && typeof raw.ask_id === "string" && raw.ask_id.trim()) {
    return Object.freeze({ kind: "ask", ask_id: raw.ask_id.trim() });
  }
  if (raw.kind === "peer" && typeof raw.peer === "string" && raw.peer.trim()) {
    return Object.freeze({ kind: "peer", peer: raw.peer.trim() });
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
  return candidates[0] ?? Object.freeze({ kind: "all" });
}

/**
 * Pure closed-state transition function for a reactive reply subscription.
 * States: Active { lastSeq } | Delivered { seq } | Cancelled.
 *
 * @param {{ phase: "Active", lastSeq: number | null } | { phase: "Delivered", seq: number } | { phase: "Cancelled" }} state
 * @param {{ type: "MATCH", seq: number } | { type: "CANCEL" }} event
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
  "artifact_reviewed",
  "peer_message",
]);

/**
 * Check whether an event matches a normalized subscription target.
 *
 * @param {{ kind: string, thread_id?: string, artifact_id?: string, ask_id?: string, peer?: string }} target
 * @param {Record<string, unknown> | null | undefined} ev
 */
export function matchesSubscriptionTarget(target, ev) {
  if (!ev || typeof ev !== "object") return false;
  if (typeof ev.kind === "string" && !REPLY_EVENT_KINDS.has(ev.kind)) {
    return false;
  }
  switch (target.kind) {
    case "all":
      return true;
    case "thread":
      return ev.thread_id === target.thread_id;
    case "artifact":
      return ev.artifact_id === target.artifact_id;
    case "ask":
      return ev.kind === "ask_replied" && ev.ask_id === target.ask_id;
    case "peer":
      return ev.kind === "peer_message" && ev.to === target.peer;
    default:
      return false;
  }
}

function buildFilterSearchParams(filter, since, timeoutMs) {
  const params = new URLSearchParams();
  if (filter && typeof filter === "object") {
    const target = normalizeSubscriptionTarget(filter);
    if (target.kind === "thread") params.set("thread_id", target.thread_id);
    if (target.kind === "artifact") params.set("artifact_id", target.artifact_id);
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

  /**
   * @param {{ baseUrl: string, token?: string | null, selfPrincipal?: string | null, backoff?: { baseDelayMs?: number, maxDelayMs?: number }, initialCursor?: string | null, filter?: Record<string, unknown> | null, since?: number | null }} options
   */
  constructor(options) {
    super();
    this.#baseUrl = options.baseUrl;
    this.#token = options.token ?? null;
    this.#selfPrincipal = options.selfPrincipal ?? null;
    this.#backoff = options.backoff ?? DEFAULT_BACKOFF;
    this.#filter = options.filter ? normalizeSubscriptionTarget(options.filter) : null;
    this.#initialSince =
      typeof options.since === "number" && Number.isInteger(options.since) && options.since >= 0
        ? options.since
        : null;
    this.#state = createConnectionState(options.initialCursor ?? null);
  }

  get state() {
    return this.#state;
  }

  /**
   * Register a reactive reply subscription on this watcher.
   * When `since` is supplied, performs a zero-race `/api/wait` replay check in addition to live SSE matching.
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
    };
    this.#subscriptions.set(id, entry);

    if (validSince !== null) {
      void this.#replayOnceForSubscription(entry);
    }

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

  #deliverToSubscriptions(payload) {
    if (!payload || typeof payload !== "object") return;
    if (
      this.#selfPrincipal &&
      (payload.actor === this.#selfPrincipal || payload.from === this.#selfPrincipal)
    ) {
      return;
    }
    const seq = typeof payload.seq === "number" ? payload.seq : 0;
    for (const [id, entry] of [...this.#subscriptions.entries()]) {
      if (entry.state.phase !== "Active") continue;
      if (!matchesSubscriptionTarget(entry.target, payload)) continue;
      const { state, emit } = transitionReplySubscription(
        entry.state,
        { type: "MATCH", seq },
        entry.once,
      );
      entry.state = state;
      if (state.phase !== "Active") {
        this.#subscriptions.delete(id);
      }
      if (emit) {
        this.emit("reply", payload, {
          id: entry.id,
          target: entry.target,
          since: entry.since,
          once: entry.once,
          state: entry.state,
        });
      }
    }
  }

  async #replayOnceForSubscription(entry) {
    if (entry.state.phase !== "Active") return;
    const params = buildFilterSearchParams(entry.target, entry.since, 1);
    const url = new URL(`/api/wait?${params.toString()}`, `${this.#baseUrl}/`);
    const mod = url.protocol === "https:" ? https : http;
    /** @type {Record<string, string>} */
    const headers = { Accept: "application/json" };
    if (this.#token) {
      headers.Authorization = `Bearer ${this.#token}`;
    }
    try {
      const resp = await new Promise((resolve, reject) => {
        const req = mod.request(url, { method: "GET", headers, timeout: 3000 }, (res) => {
          res.setEncoding("utf8");
          let raw = "";
          res.on("data", (c) => {
            raw += c;
          });
          res.on("end", () => resolve({ status: res.statusCode ?? 0, raw }));
        });
        req.on("timeout", () => req.destroy(new Error("replay check timeout")));
        req.on("error", reject);
        req.end();
      });
      if (resp.status === 200 && entry.state.phase === "Active") {
        const parsed = JSON.parse(resp.raw);
        if (parsed && parsed.matched && parsed.event) {
          this.#deliverToSubscriptions(parsed.event);
        }
      }
    } catch {
      // Replay check is best-effort when watcher is offline or disconnected; live SSE continues.
    }
  }

  #dispatch(event) {
    const prev = this.#state;
    const { state, effects } = transition(prev, event, {
      selfPrincipal: this.#selfPrincipal,
      backoff: this.#backoff,
    });
    this.#state = state;
    if (state !== prev) {
      this.emit("state", state);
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

  #closeActiveStream() {
    if (this.#res) {
      this.#res.removeAllListeners();
      this.#res.destroy();
      this.#res = null;
    }
    if (this.#req) {
      this.#req.removeAllListeners();
      this.#req.destroy();
      this.#req = null;
    }
  }

  #openSse(cursor) {
    this.#closeActiveStream();
    const params = buildFilterSearchParams(
      this.#filter,
      cursor ? null : this.#initialSince,
      null,
    );
    const qs = params.toString();
    const url = new URL(qs ? `/api/events?${qs}` : "/api/events", this.#baseUrl);
    const mod = url.protocol === "https:" ? https : http;
    /** @type {Record<string, string>} */
    const headers = {
      Accept: "text/event-stream",
      "Cache-Control": "no-cache",
    };
    if (this.#token) {
      headers.Authorization = `Bearer ${this.#token}`;
    }
    if (cursor) {
      headers["Last-Event-ID"] = cursor;
    }

    const req = mod.request(url, { method: "GET", headers }, (res) => {
      if (this.#req !== req) {
        res.destroy();
        return;
      }
      if (!res.statusCode || res.statusCode < 200 || res.statusCode >= 300) {
        const status = res.statusCode ?? 0;
        res.resume();
        this.#closeActiveStream();
        this.#dispatch({ type: "ERROR", error: `SSE HTTP ${status}`, now: Date.now() });
        return;
      }

      this.#res = res;
      res.setEncoding("utf8");
      this.#dispatch({ type: "CONNECTED", transport: "http", cursor });

      let buffer = "";
      res.on("data", (chunk) => {
        buffer += chunk;
        let sepIdx = buffer.search(/\r?\n\r?\n/);
        while (sepIdx !== -1) {
          const block = buffer.slice(0, sepIdx);
          const sepMatch = buffer.slice(sepIdx).match(/^\r?\n\r?\n/);
          buffer = buffer.slice(sepIdx + (sepMatch ? sepMatch[0].length : 2));
          const parsed = parseSseBlock(block);
          if (parsed) {
            this.emit("event", parsed.payload, parsed.id);
            this.#deliverToSubscriptions(parsed.payload);
            this.#dispatch({
              type: "EVENT_RECEIVED",
              eventId: parsed.id,
              event: parsed.payload,
            });
          }
          sepIdx = buffer.search(/\r?\n\r?\n/);
        }
      });

      res.on("end", () => {
        if (this.#state.kind === "Live" || this.#state.kind === "Connecting") {
          this.#closeActiveStream();
          this.#dispatch({ type: "ERROR", error: "SSE stream ended", now: Date.now() });
        }
      });

      res.on("error", (err) => {
        if (this.#state.kind === "Live" || this.#state.kind === "Connecting") {
          this.#closeActiveStream();
          this.#dispatch({ type: "ERROR", error: err.message, now: Date.now() });
        }
      });
    });

    this.#req = req;
    req.on("error", (err) => {
      if (this.#req !== req) return;
      this.#closeActiveStream();
      this.#dispatch({ type: "ERROR", error: err.message, now: Date.now() });
    });
    req.end();
  }
}

/**
 * Dual-transport Postbox client:
 * - Local Unix domain socket (`local.sock`) for sub-10ms local peer RPC.
 * - HTTP + SSE for durable threads, GTD state commands, search, and push events.
 */
export class PostboxClient {
  #idleSockets = [];

  /**
   * @param {{ socketPath?: string, baseUrl?: string, token?: string | null, principal?: string, requestTimeoutMs?: number, backoff?: { baseDelayMs?: number, maxDelayMs?: number } }} [options]
   */
  constructor(options = {}) {
    this.socketPath = options.socketPath ?? defaultSocketPath();
    this.baseUrl = (
      options.baseUrl ??
      process.env.POSTBOX_URL ??
      process.env.POSTBOX_SERVER ??
      DEFAULT_BASE_URL
    ).replace(/\/+$/, "");
    this.token = options.token ?? process.env.POSTBOX_TOKEN ?? null;
    this.principal = options.principal ?? process.env.POSTBOX_PRINCIPAL ?? "pi-agent";
    this.requestTimeoutMs = options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;
    this.backoff = options.backoff ?? DEFAULT_BACKOFF;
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

      const timer = setTimeout(() => {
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
            reject(new PostboxRpcError(parsed.code ?? "rpc_error", parsed.message ?? "unknown error"));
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
   */
  async rpcHttp(req) {
    const parsed = await this.httpJson("POST", "/api/rpc", req);
    if (parsed && parsed.status === "err") {
      throw new PostboxRpcError(parsed.code ?? "rpc_error", parsed.message ?? "unknown error");
    }
    return parsed;
  }

  /**
   * Perform an RPC call preferring local Unix socket, with optional HTTP fallback.
   * @param {object} req
   * @param {{ timeoutMs?: number, fallbackToHttp?: boolean }} [opts]
   */
  async rpc(req, opts = {}) {
    const timeoutMs = opts.timeoutMs ?? this.requestTimeoutMs;
    try {
      return await this.unixRpc(req, timeoutMs);
    } catch (err) {
      const fallback = opts.fallbackToHttp !== false;
      const code = err && typeof err === "object" ? err.code : undefined;
      if (fallback && (code === "ENOENT" || code === "ECONNREFUSED" || code === "EACCES")) {
        return this.rpcHttp(req);
      }
      throw err;
    }
  }

  // --- Fast peer RPC helpers ---

  async ping() {
    return this.rpc({ op: "ping" });
  }

  /**
   * @param {{ id: string, name: string, machine: string, cwd: string }} info
   */
  async register({ id, name, machine, cwd }) {
    return this.rpc({ op: "register", id, name, machine, cwd });
  }

  async listPeers() {
    const resp = await this.rpc({ op: "list_peers" });
    return resp.peers ?? [];
  }

  /**
   * @param {{ from?: string, to: string, text: string, threadId?: string }} params
   */
  async send({ from = this.principal, to, text, threadId }) {
    const req = { op: "send", from, to, text };
    if (threadId) {
      req.thread_id = threadId;
    }
    return this.rpc(req);
  }

  /**
   * @param {string} [peer]
   */
  async pollInbox(peer = this.principal) {
    const resp = await this.rpc({ op: "poll_inbox", peer });
    return resp.messages ?? [];
  }

  /**
   * @param {{ from?: string, to: string, text: string, timeoutMs?: number }} params
   */
  async ask({ from = this.principal, to, text, timeoutMs = 30_000 }) {
    return this.rpc(
      { op: "ask", from, to, text, timeout_ms: timeoutMs },
      { timeoutMs: timeoutMs + 2000 },
    );
  }

  /**
   * @param {{ askId: string, from?: string, text: string }} params
   */
  async reply({ askId, from = this.principal, text }) {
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

  /**
   * @param {{ slug: string, title: string, subscribers?: [string, string][], target?: string | { agent: string } }} body
   */
  async createThread({ slug, title, subscribers = [], target = "any" }) {
    return this.httpJson("POST", "/api/threads", {
      slug,
      title,
      subscribers,
      target: encodeTarget(target),
    });
  }

  /**
   * @param {string} threadId
   * @param {object} commandBody
   */
  async sendCommand(threadId, commandBody) {
    return this.httpJson("POST", `/api/threads/${encodeURIComponent(threadId)}/command`, commandBody);
  }

  /**
   * @param {string} threadId
   * @param {{ kind: string, body: string }} message
   */
  async postMessage(threadId, { kind, body }) {
    return this.httpJson("POST", `/api/threads/${encodeURIComponent(threadId)}/messages`, {
      kind,
      body,
    });
  }

  /**
   * Publish an artifact through `POST /api/artifacts` so `PublishScanner` enforces secret and infra policy.
   *
   * @param {{ title: string, kind?: string, body?: string, payload?: Record<string, unknown>, threadId?: string, slug?: string, artifactId?: string, private?: boolean, allowInfra?: boolean, customInfraPatterns?: string[] }} input
   */
  async publishArtifact({
    title,
    kind = "markdown",
    body,
    payload,
    threadId,
    slug,
    artifactId,
    private: isPrivate = false,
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
    if (Array.isArray(customInfraPatterns) && customInfraPatterns.length > 0) {
      reqBody.custom_infra_patterns = customInfraPatterns;
    }
    return this.httpJson("POST", "/api/artifacts", reqBody);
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
   * Block via `GET /api/wait` until the next matching event arrives (or replay immediately when `since` is set).
   * Returns `{ matched: true, event }` on 200 or `{ matched: false, timeout: true, last_seq }` on 408.
   *
   * @param {{ threadId?: string, artifactId?: string, askId?: string, peer?: string, since?: number | null, timeoutMs?: number }} [opts]
   */
  waitForReply(opts = {}) {
    const waitMs =
      typeof opts.timeoutMs === "number" && opts.timeoutMs > 0
        ? Math.min(Math.floor(opts.timeoutMs), 300_000)
        : 30_000;
    const params = buildFilterSearchParams(
      {
        threadId: opts.threadId,
        artifactId: opts.artifactId,
        askId: opts.askId,
        peer: opts.peer,
      },
      opts.since ?? null,
      waitMs,
    );
    const routePath = `/api/wait?${params.toString()}`;
    const url = new URL(routePath, `${this.baseUrl}/`);
    const mod = url.protocol === "https:" ? https : http;
    /** @type {Record<string, string>} */
    const headers = { Accept: "application/json" };
    if (this.token) {
      headers.Authorization = `Bearer ${this.token}`;
    }
    const clientTimeout = Math.max(waitMs + 5_000, this.requestTimeoutMs);

    return new Promise((resolve, reject) => {
      const req = mod.request(url, { method: "GET", headers, timeout: clientTimeout }, (res) => {
        res.setEncoding("utf8");
        let raw = "";
        res.on("data", (chunk) => {
          raw += chunk;
        });
        res.on("end", () => {
          const status = res.statusCode ?? 0;
          if (status !== 200 && status !== 408) {
            reject(new PostboxHttpError(status, raw.trim() || res.statusMessage || "request failed"));
            return;
          }
          try {
            resolve(JSON.parse(raw));
          } catch (err) {
            reject(new PostboxHttpError(status, `invalid JSON response: ${err.message}`));
          }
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
   * @param {{ selfPrincipal?: string | null, initialCursor?: string | null, backoff?: { baseDelayMs?: number, maxDelayMs?: number }, filter?: Record<string, unknown> | null, since?: number | null }} [opts]
   */
  createWatcher(opts = {}) {
    return new PostboxWatcher({
      baseUrl: this.baseUrl,
      token: this.token,
      selfPrincipal: opts.selfPrincipal ?? this.principal,
      backoff: opts.backoff ?? this.backoff,
      initialCursor: opts.initialCursor ?? null,
      filter: opts.filter ?? null,
      since: opts.since ?? null,
    });
  }

  /**
   * Perform an HTTP JSON request using Node built-in `http`/`https`.
   * @param {string} method
   * @param {string} routePath
   * @param {unknown} [body]
   */
  httpJson(method, routePath, body) {
    const url = new URL(routePath, `${this.baseUrl}/`);
    const mod = url.protocol === "https:" ? https : http;
    const payload = body === undefined ? null : JSON.stringify(body);
    /** @type {Record<string, string>} */
    const headers = {
      Accept: "application/json",
    };
    if (this.token) {
      headers.Authorization = `Bearer ${this.token}`;
    }
    if (payload !== null) {
      headers["Content-Type"] = "application/json";
      headers["Content-Length"] = String(Buffer.byteLength(payload, "utf8"));
    }

    return new Promise((resolve, reject) => {
      const req = mod.request(url, { method, headers, timeout: this.requestTimeoutMs }, (res) => {
        res.setEncoding("utf8");
        let raw = "";
        res.on("data", (chunk) => {
          raw += chunk;
        });
        res.on("end", () => {
          const status = res.statusCode ?? 0;
          if (status < 200 || status >= 300) {
            reject(new PostboxHttpError(status, raw.trim() || res.statusMessage || "request failed"));
            return;
          }
          if (raw.length === 0) {
            resolve(null);
            return;
          }
          try {
            resolve(JSON.parse(raw));
          } catch (err) {
            reject(new PostboxHttpError(status, `invalid JSON response: ${err.message}`));
          }
        });
      });

      req.on("timeout", () => {
        req.destroy(new Error(`HTTP ${method} ${routePath} timed out after ${this.requestTimeoutMs} ms`));
      });
      req.on("error", reject);
      if (payload !== null) {
        req.write(payload);
      }
      req.end();
    });
  }
}
