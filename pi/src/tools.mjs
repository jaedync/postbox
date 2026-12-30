import { formatArtifactRead, formatThreadPage, readArtifact, readThread } from "./attachments.mjs";
import { channelNameFrom, placeThread, projectChannel } from "./channels.mjs";
import { encodeTarget } from "./client.mjs";
import { toolRenderers } from "./tool_rows.mjs";

const VALID_SUB_MODES = new Set(["wake", "digest", "silent"]);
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
const MAX_SEARCH_LIMIT = 100;
/** Hub id pattern: 1 to 64 ASCII letters, digits, dashes or underscores (no dots, slashes or whitespace). */
const VALID_HUB_ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;

export class ToolValidationError extends Error {
  /**
   * @param {string} toolName
   * @param {string} message
   */
  constructor(toolName, message) {
    super(`Validation error in ${toolName}: ${message}`);
    this.name = "ToolValidationError";
    this.toolName = toolName;
    this.code = "validation_error";
  }
}

function assertObject(toolName, params) {
  if (!params || typeof params !== "object" || Array.isArray(params)) {
    throw new ToolValidationError(toolName, "parameters must be an object");
  }
  return params;
}

function requireNonEmptyString(toolName, obj, field) {
  const val = obj[field];
  if (typeof val !== "string" || val.trim().length === 0) {
    throw new ToolValidationError(toolName, `field "${field}" must be a non-empty string`);
  }
  return val.trim();
}

function optionalNonEmptyString(toolName, obj, field) {
  if (obj[field] === undefined || obj[field] === null) {
    return undefined;
  }
  return requireNonEmptyString(toolName, obj, field);
}

const MAX_WOKEN = 64;

/** The agents that a post wakes. Nobody wakes from a name in the text alone. */
function optionalWake(toolName, obj) {
  if (obj.wake === undefined || obj.wake === null) return undefined;
  const names = obj.wake;
  if (!Array.isArray(names) || names.length > MAX_WOKEN || names.some((name) => typeof name !== "string" || !name.trim())) {
    throw new ToolValidationError(toolName, `field "wake" must be a list of up to ${MAX_WOKEN} agent names`);
  }
  return names.length ? names.map((name) => name.trim()) : undefined;
}

const NOT_WOKEN = {
  unknown: "no agent has this name",
  ambiguous: "several agents have this name, so use the full address",
  away: "does not listen now",
  yourself: "is you",
  limit: "this thread has used its agent wakes for now; a post of the owner starts them again",
};

/** Say who has the post now, so that the agent does not wait for one that did not wake. */
function wakeResult(asked, message) {
  if (!asked) return "";
  const woken = message.notified ?? [];
  const others = message.not_woken ?? [];
  if (!woken.length && !others.length) return " Nobody was woken: this Postbox server is too old for it.";
  const names = woken.map(({ notify_peer }) => notify_peer.split("@")[0]).join(", ");
  const reasons = others.map(({ name, reason }) => `${name} (${NOT_WOKEN[reason] ?? reason})`).join(", ");
  return `${names ? ` Woke ${names}.` : ""}${reasons ? ` Not woken: ${reasons}.` : ""}`;
}

/** A channel is for a new thread. A reply stays in the channel of its thread. */
function optionalChannel(toolName, obj, isNew) {
  if (obj.channel === undefined || obj.channel === null) return undefined;
  if (!isNew) throw new ToolValidationError(toolName, 'field "channel" is for a new thread: a reply stays in the channel of its thread');
  const channel = channelNameFrom(obj.channel);
  if (!channel) throw new ToolValidationError(toolName, 'field "channel" must be a channel name, for example "infra"');
  return channel;
}

function optionalValidId(toolName, obj, field) {
  const val = obj[field];
  if (val === undefined || val === null) {
    return undefined;
  }
  if (typeof val !== "string" || !VALID_HUB_ID.test(val)) {
    throw new ToolValidationError(
      toolName,
      `field "${field}" must be 1 to 64 letters, digits, dashes or underscores`,
    );
  }
  return val;
}

function requireTarget(toolName, obj, field) {
  const val = obj[field];
  if (val === undefined || val === null) {
    throw new ToolValidationError(toolName, `field "${field}" is required`);
  }
  try {
    return encodeTarget(val);
  } catch (err) {
    throw new ToolValidationError(
      toolName,
      `field "${field}" is invalid: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
}

// Hub peers have a wire address. Unix registrations use the broker name,
// except for hub peers mirrored into the broker with their address as id.
function peerAddress(peer) {
  const { address: wire, id, name, machine } = peer ?? {};
  let address = wire ?? name;
  if (!wire && typeof id === "string" && id.includes("@")) address = id;
  if (!wire && !id && typeof name === "string" && !name.includes("@") && typeof machine === "string") {
    address = `${name}@${machine}`;
  }
  if (typeof address !== "string" || !/^[\w.-]+(?:@[\w.-]+)?$/.test(address)) {
    throw new Error("Invalid Postbox peer address. Refresh postbox_peers.");
  }
  return address;
}

async function resolveHandoff(client, target) {
  // A canonical principal is already a routing key, not a directory alias.
  if (target === "any" || /^\S+::[\w.-]+(?:@[\w.-]+)?$/.test(target.agent)) return target;
  let peers;
  try {
    peers = await client.listPeers();
  } catch (err) {
    throw new Error(`Cannot verify the target. Retry postbox_peers. ${err.message}`, { cause: err });
  }
  const addresses = peers.map(peerAddress);
  const matches = [...new Set(addresses.filter((addr) =>
    addr === target.agent || addr.split("@")[0] === target.agent))];
  if (matches.length !== 1) {
    const reason = matches.length
      ? `Ambiguous peer. Choose an address: ${matches.join(", ")}.`
      : "Unknown peer. Choose an address from postbox_peers.";
    throw new ToolValidationError("postbox_handoff", reason);
  }
  return { agent: matches[0] };
}

function validateSubscribers(toolName, raw) {
  if (raw === undefined || raw === null) {
    return [];
  }
  if (!Array.isArray(raw)) {
    throw new ToolValidationError(toolName, 'field "subscribers" must be an array of [agent, mode] pairs');
  }
  return raw.map((entry, idx) => {
    if (!Array.isArray(entry) || entry.length !== 2) {
      throw new ToolValidationError(toolName, `subscribers[${idx}] must be [agent, mode]`);
    }
    const [agent, mode] = entry;
    if (typeof agent !== "string" || agent.trim().length === 0) {
      throw new ToolValidationError(toolName, `subscribers[${idx}][0] must be a non-empty agent string`);
    }
    if (typeof mode !== "string" || !VALID_SUB_MODES.has(mode)) {
      throw new ToolValidationError(toolName, `subscribers[${idx}][1] must be wake, digest, or silent`);
    }
    return [agent.trim(), mode];
  });
}

/**
 * Validate and normalize parameters for any Postbox Pi tool.
 * Throws `ToolValidationError` on invalid input.
 *
 * @param {string} toolName
 * @param {unknown} rawParams
 * @param {string} [defaultPrincipal]
 */
const OPTIONAL_EMPTY_TOOLS = new Set(["postbox_peers", "postbox_status", "postbox_whoami"]);

/** One path or a list of paths. */
function optionalPaths(toolName, p) {
  if (p.path === undefined || p.path === null) return undefined;
  const paths = Array.isArray(p.path) ? p.path : [p.path];
  if (paths.length === 0 || !paths.every((item) => typeof item === "string" && item.trim().length > 0)) {
    throw new ToolValidationError(toolName, 'field "path" must be a non-empty string or an array of them');
  }
  return paths;
}

export function validateToolParams(toolName, rawParams, defaultPrincipal = "pi-agent") {
  const p = rawParams === undefined && OPTIONAL_EMPTY_TOOLS.has(toolName) ? {} : assertObject(toolName, rawParams);

  switch (toolName) {
    case "postbox_send":
      return {
        to: requireNonEmptyString(toolName, p, "to"),
        text: requireNonEmptyString(toolName, p, "text"),
        from: optionalNonEmptyString(toolName, p, "from"),
        thread_id: optionalNonEmptyString(toolName, p, "thread_id"),
      };

    case "postbox_ask": {
      let timeoutMs = 30_000;
      if (p.timeout_ms !== undefined) {
        if (!Number.isSafeInteger(p.timeout_ms) || p.timeout_ms < 1) {
          throw new ToolValidationError(
            toolName,
            'field "timeout_ms" must be a positive safe integer',
          );
        }
        timeoutMs = p.timeout_ms;
      }
      return {
        to: requireNonEmptyString(toolName, p, "to"),
        text: requireNonEmptyString(toolName, p, "text"),
        from: optionalNonEmptyString(toolName, p, "from"),
        timeout_ms: timeoutMs,
      };
    }

    case "postbox_reply":
      return {
        ask_id: requireNonEmptyString(toolName, p, "ask_id"),
        text: requireNonEmptyString(toolName, p, "text"),
        from: optionalNonEmptyString(toolName, p, "from"),
      };

    case "postbox_peers":
      return {};

    case "postbox_post": {
      const threadId = optionalNonEmptyString(toolName, p, "thread_id");
      const channel = optionalChannel(toolName, p, !threadId);
      const wake = optionalWake(toolName, p);
      if (threadId) {
        return {
          mode: "append",
          thread_id: threadId,
          kind: optionalNonEmptyString(toolName, p, "kind") ?? "message",
          body: requireNonEmptyString(toolName, p, "body"),
          ...(wake ? { wake } : {}),
        };
      }
      if (wake && !optionalNonEmptyString(toolName, p, "body")) {
        throw new ToolValidationError(toolName, 'field "wake" needs a "body": the agents get that text');
      }
      const slug = optionalNonEmptyString(toolName, p, "slug");
      const title = optionalNonEmptyString(toolName, p, "title");
      if (!slug || !title) {
        throw new ToolValidationError(
          toolName,
          'provide either "thread_id" with "body", or both "slug" and "title" to create a thread',
        );
      }
      return {
        mode: "create",
        slug,
        title,
        body: optionalNonEmptyString(toolName, p, "body"),
        kind: optionalNonEmptyString(toolName, p, "kind") ?? "message",
        target: p.target === undefined ? "any" : requireTarget(toolName, p, "target"),
        subscribers: validateSubscribers(toolName, p.subscribers),
        ...(channel ? { channel } : {}),
        ...(wake ? { wake } : {}),
      };
    }

    case "postbox_claim": {
      const threadId = requireNonEmptyString(toolName, p, "thread_id");
      if (p.renew !== undefined && typeof p.renew !== "boolean") {
        throw new ToolValidationError(toolName, 'field "renew" must be a boolean');
      }
      return { thread_id: threadId, renew: p.renew === true };
    }

    case "postbox_handoff":
      return {
        thread_id: requireNonEmptyString(toolName, p, "thread_id"),
        next_target: requireTarget(toolName, p, "next_target"),
      };

    case "postbox_snooze": {
      const threadId = requireNonEmptyString(toolName, p, "thread_id");
      const hasWakeAt = p.wake_at !== undefined && p.wake_at !== null;
      const hasDuration = p.duration_seconds !== undefined && p.duration_seconds !== null;
      if (!hasWakeAt && !hasDuration) {
        throw new ToolValidationError(toolName, 'provide either "wake_at" or "duration_seconds"');
      }
      let wakeAt;
      if (hasWakeAt) {
        if (!Number.isInteger(p.wake_at) || p.wake_at <= 0) {
          throw new ToolValidationError(toolName, 'field "wake_at" must be a positive Unix timestamp in seconds');
        }
        wakeAt = p.wake_at;
      } else {
        if (!Number.isInteger(p.duration_seconds) || p.duration_seconds <= 0) {
          throw new ToolValidationError(toolName, 'field "duration_seconds" must be a positive integer');
        }
        wakeAt = Math.floor(Date.now() / 1000) + p.duration_seconds;
      }
      return { thread_id: threadId, wake_at: wakeAt };
    }

    case "postbox_settle":
      return { thread_id: requireNonEmptyString(toolName, p, "thread_id") };

    case "postbox_subscribe": {
      const threadId = requireNonEmptyString(toolName, p, "thread_id");
      const mode = requireNonEmptyString(toolName, p, "mode");
      if (!VALID_SUB_MODES.has(mode)) {
        throw new ToolValidationError(toolName, 'field "mode" must be one of: wake, digest, silent');
      }
      return {
        thread_id: threadId,
        agent: optionalNonEmptyString(toolName, p, "agent") ?? defaultPrincipal,
        mode,
      };
    }

    case "postbox_search": {
      const query = requireNonEmptyString(toolName, p, "query");
      let limit = 20;
      if (p.limit !== undefined) {
        if (!Number.isInteger(p.limit) || p.limit < 1 || p.limit > MAX_SEARCH_LIMIT) {
          throw new ToolValidationError(
            toolName,
            `field "limit" must be an integer between 1 and ${MAX_SEARCH_LIMIT}`,
          );
        }
        limit = p.limit;
      }
      return { query, limit };
    }

    case "postbox_ask_human": {
      const threadId = requireNonEmptyString(toolName, p, "thread_id");
      const prompt = optionalNonEmptyString(toolName, p, "prompt") ?? optionalNonEmptyString(toolName, p, "body");
      const artifactId = optionalNonEmptyString(toolName, p, "artifact_id");
      let subscribe = true;
      if (p.subscribe !== undefined) {
        if (typeof p.subscribe !== "boolean") {
          throw new ToolValidationError(toolName, 'field "subscribe" must be a boolean');
        }
        subscribe = p.subscribe;
      }
      return { thread_id: threadId, prompt, artifact_id: artifactId, subscribe };
    }

    case "postbox_subscribe_reply": {
      const threadId = optionalNonEmptyString(toolName, p, "thread_id");
      const artifactId = optionalNonEmptyString(toolName, p, "artifact_id");
      const askId = optionalNonEmptyString(toolName, p, "ask_id");
      const peer = optionalNonEmptyString(toolName, p, "peer");
      const count = [threadId, artifactId, askId, peer].filter(Boolean).length;
      if (count === 0) {
        throw new ToolValidationError(
          toolName,
          'provide one target field: "thread_id", "artifact_id", "ask_id", or "peer"',
        );
      }
      if (count > 1) {
        throw new ToolValidationError(
          toolName,
          'provide at most one target field: "thread_id", "artifact_id", "ask_id", or "peer"',
        );
      }
      let since;
      if (p.since !== undefined && p.since !== null) {
        if (!Number.isInteger(p.since) || p.since < 0) {
          throw new ToolValidationError(toolName, 'field "since" must be a non-negative integer');
        }
        since = p.since;
      }
      let once = true;
      if (p.once !== undefined) {
        if (typeof p.once !== "boolean") {
          throw new ToolValidationError(toolName, 'field "once" must be a boolean');
        }
        once = p.once;
      }
      return {
        thread_id: threadId,
        artifact_id: artifactId,
        ask_id: askId,
        peer,
        since,
        once,
      };
    }

    case "postbox_publish": {
      const body = optionalNonEmptyString(toolName, p, "body") ?? optionalNonEmptyString(toolName, p, "content");
      let payload;
      if (p.payload !== undefined && p.payload !== null) {
        if (typeof p.payload !== "object" || Array.isArray(p.payload)) {
          throw new ToolValidationError(toolName, 'field "payload" must be an object');
        }
        payload = p.payload;
      }
      const paths = optionalPaths(toolName, p);
      if (paths && (body || payload)) {
        throw new ToolValidationError(toolName, 'provide "path", or "content" or "payload", not both');
      }
      if (!paths && !body && !payload) {
        throw new ToolValidationError(toolName, 'provide "path", "content" (or "body") or "payload"');
      }
      // Without a kind, a path selects its own kind.
      const kind = optionalNonEmptyString(toolName, p, "kind") ?? (paths ? undefined : "markdown");
      if (kind !== undefined && !VALID_ARTIFACT_KINDS.has(kind)) {
        throw new ToolValidationError(
          toolName,
          `field "kind" must be one of: ${[...VALID_ARTIFACT_KINDS].join(", ")}`,
        );
      }
      const threadId = optionalNonEmptyString(toolName, p, "thread_id");
      const slug = optionalNonEmptyString(toolName, p, "slug");
      const artifactId = optionalNonEmptyString(toolName, p, "artifact_id");
      const title = paths
        ? optionalNonEmptyString(toolName, p, "title")
        : threadId
        ? optionalNonEmptyString(toolName, p, "title") ?? slug ?? `Artifact for ${threadId}`
        : requireNonEmptyString(toolName, p, "title");
      let isPrivate = true;
      if (p.private !== undefined) {
        if (typeof p.private !== "boolean") {
          throw new ToolValidationError(toolName, 'field "private" must be a boolean');
        }
        isPrivate = p.private;
      }
      let allowInfra = false;
      if (p.allow_infra !== undefined) {
        if (typeof p.allow_infra !== "boolean") {
          throw new ToolValidationError(toolName, 'field "allow_infra" must be a boolean');
        }
        allowInfra = p.allow_infra;
      }
      let createThread = true;
      if (p.create_thread !== undefined) {
        if (typeof p.create_thread !== "boolean") {
          throw new ToolValidationError(toolName, 'field "create_thread" must be a boolean');
        }
        createThread = p.create_thread;
      }
      const channel = optionalChannel(toolName, p, !threadId && !artifactId && createThread);
      return {
        title,
        kind,
        body,
        payload,
        ...(paths ? { paths } : {}),
        thread_id: threadId,
        slug,
        artifact_id: artifactId,
        private: isPrivate,
        allow_infra: allowInfra,
        create_thread: createThread,
        ...(channel ? { channel } : {}),
      };
    }

    case "postbox_status":
    case "postbox_whoami":
      return {};

    case "postbox_react":
      return {
        thread_id: requireNonEmptyString(toolName, p, "thread_id"),
        message_id: requireNonEmptyString(toolName, p, "message_id"),
        emoji: requireNonEmptyString(toolName, p, "emoji"),
      };

    case "postbox_mark_read":
      return {
        thread_id: requireNonEmptyString(toolName, p, "thread_id"),
        last_read_message_id: optionalNonEmptyString(toolName, p, "last_read_message_id"),
      };

    case "postbox_read": {
      const threadId = optionalValidId(toolName, p, "thread_id");
      const artifactId = optionalValidId(toolName, p, "artifact_id");
      if (Boolean(threadId) === Boolean(artifactId)) {
        throw new ToolValidationError(toolName, 'provide exactly one of "thread_id" or "artifact_id"');
      }
      let limit = 20;
      if (p.limit !== undefined) {
        if (!Number.isInteger(p.limit) || p.limit < 1 || p.limit > MAX_SEARCH_LIMIT) {
          throw new ToolValidationError(toolName, `field "limit" must be an integer between 1 and ${MAX_SEARCH_LIMIT}`);
        }
        limit = p.limit;
      }
      let rev;
      if (p.rev !== undefined && p.rev !== null) {
        if (!Number.isInteger(p.rev) || p.rev < 1) throw new ToolValidationError(toolName, 'field "rev" must be a positive integer');
        if (!artifactId) throw new ToolValidationError(toolName, 'field "rev" needs "artifact_id"');
        rev = p.rev;
      }
      if (p.offset !== undefined && (!threadId || !Number.isSafeInteger(p.offset) || p.offset < 0)) {
        throw new ToolValidationError(toolName, 'field "offset" needs a thread and a nonnegative integer');
      }
      return { thread_id: threadId, artifact_id: artifactId, limit, offset: p.offset ?? 0, rev };
    }

    default:
      throw new ToolValidationError(toolName, "unknown Postbox tool");
  }
}

/**
 * Plain data for a reply subscription. Pi clones and saves every tool result,
 * so a live handle with methods or getters must never reach `details`.
 * @param {unknown} sub
 */
export function subscriptionSummary(sub) {
  if (!sub || typeof sub !== "object") return null;
  const target = sub.target && typeof sub.target === "object" ? { ...sub.target } : null;
  let phase = null;
  try {
    phase = typeof sub.state?.phase === "string" ? sub.state.phase : null;
  } catch {
    phase = null; // A broken getter must not fail the tool after the subscription is saved.
  }
  return {
    id: typeof sub.id === "string" ? sub.id : null,
    target,
    since: Number.isSafeInteger(sub.since) ? sub.since : null,
    once: sub.once !== false,
    phase,
  };
}

function okResult(text, details) {
  return {
    content: [{ type: "text", text }],
    details,
  };
}

function errorResult(err) {
  const code =
    err instanceof ToolValidationError
      ? err.code
      : typeof err?.code === "string"
        ? err.code
        : typeof err?.status === "number"
          ? `http_${err.status}`
          : "postbox_error";
  const message = err instanceof Error ? err.message : String(err);
  return {
    isError: true,
    content: [{ type: "text", text: message }],
    details: { ok: false, code, message },
  };
}

function wrapTool(def, client, handler) {
  return {
    ...def,
    async execute(_id, rawParams, _signal, _onUpdate, ctx) {
      try {
        const validated = validateToolParams(def.name, rawParams, client.principal);
        return await handler(validated, ctx);
      } catch (err) {
        return errorResult(err);
      }
    },
  };
}

/** The hub gives the same refusal when another agent has the thread and when nobody can have it. */
function whyNoClaim(thread) {
  const state = thread.record?.state;
  if (state?.phase === "working") return `${thread.owner_handle ?? state.owner} has this thread and does the work.`;
  if (state?.phase === "waiting_agent") return "This thread waits for another agent.";
  return `No agent has this thread, and nobody can claim it: it is ${state?.phase === "inbox" ? "in the inbox of the owner" : state?.phase ?? "in an unknown state"}.`;
}

/**
 * Create the complete Postbox tool set for Pi registration.
 * @param {import("./client.d.ts").PostboxClient} client
 * @param {{ subscribeReply?: (opts: { target: Record<string, unknown>, since?: number | null, once?: boolean }) => unknown }} [options]
 */
export function createPostboxTools(client, options = {}) {
  const directory = options.directory ?? null;
  const place = async (threadId, channel, ctx) => placeThread(client, threadId, channel ?? (ctx?.cwd ? await (options.channelOf ?? projectChannel)(ctx.cwd) : null));
  // The owner can answer a form before the agent watches it. The first watch on an artifact
  // starts at its publication, so that answer still arrives. Later watches start at the present.
  const publishedAt = new Map();
  const notePublication = (result) => {
    if (result?.artifact?.id && Number.isSafeInteger(result.event_seq)) publishedAt.set(result.artifact.id, result.event_seq);
  };
  const subscribeReply = ({ target, since, once }, present = null) => {
    const published = target.kind === "artifact" ? publishedAt.get(target.artifact_id) : undefined;
    const subscription = options.subscribeReply({ target, since: since ?? published ?? present, once });
    // A watch with its own cursor also uses the publication up.
    if (target.kind === "artifact") publishedAt.delete(target.artifact_id);
    return subscriptionSummary(subscription);
  };
  const definitions = [
    wrapTool(
      {
        name: "postbox_send",
        label: "Send peer message",
        description: "Send a fast local RPC message to another peer over the Postbox Unix socket.",
        parameters: {
          type: "object",
          properties: {
            to: { type: "string", description: "Target peer name." },
            text: { type: "string", description: "Message text." },
            from: { type: "string", description: "Omit by default: the server enforces the authenticated session identity and rejects mismatched sender names with HTTP 403." },
            thread_id: { type: "string", description: "Optional durable thread ID." },
          },
          required: ["to", "text"],
        },
      },
      client,
      async (p) => {
        const resp = await client.send({ to: p.to, text: p.text, from: p.from, threadId: p.thread_id });
        return okResult(`Sent message ${resp.message_id ?? ""} to ${p.to}.`, resp);
      },
    ),

    wrapTool(
      {
        name: "postbox_ask",
        label: "Ask peer",
        description: "Send a blocking question to a peer over local RPC and wait for a reply.",
        parameters: {
          type: "object",
          properties: {
            to: { type: "string", description: "Target peer name." },
            text: { type: "string", description: "Question text." },
            from: { type: "string", description: "Omit by default: the server enforces the authenticated session identity and rejects mismatched sender names with HTTP 403." },
            timeout_ms: { type: "integer", minimum: 1, description: "Timeout in milliseconds (default: 30000)." },
          },
          required: ["to", "text"],
        },
      },
      client,
      async (p) => {
        const resp = await client.ask({ to: p.to, text: p.text, from: p.from, timeoutMs: p.timeout_ms });
        return okResult(resp.reply ?? "", resp);
      },
    ),

    wrapTool(
      {
        name: "postbox_reply",
        label: "Reply to peer ask",
        description: "Reply to a pending peer ask by ask_id over local RPC.",
        parameters: {
          type: "object",
          properties: {
            ask_id: { type: "string", description: "Pending ask identifier." },
            text: { type: "string", description: "Reply text." },
            from: { type: "string", description: "Omit by default: the server enforces the authenticated session identity and rejects mismatched sender names with HTTP 403." },
          },
          required: ["ask_id", "text"],
        },
      },
      client,
      async (p) => {
        const resp = await client.reply({ askId: p.ask_id, text: p.text, from: p.from });
        return okResult(`Replied to ask ${p.ask_id}.`, resp);
      },
    ),

    wrapTool(
      {
        name: "postbox_peers",
        label: "List Postbox peers",
        description: "List registered Postbox peer addresses and status.",
        parameters: {
          type: "object",
          properties: {},
        },
      },
      client,
      async () => {
        const peers = await client.listPeers();
        const text =
          peers.length === 0
            ? "No peers registered."
            : peers.map((peer) => `${peerAddress(peer)} (${peer.status})`).join("\n");
        return okResult(text, { peers });
      },
    ),

    wrapTool(
      {
        name: "postbox_post",
        label: "Post to durable thread",
        description: "Create a new durable Postbox thread or append a message to an existing thread.",
        parameters: {
          type: "object",
          properties: {
            thread_id: { type: "string", description: "Existing thread ID to append to." },
            slug: { type: "string", description: "Slug when creating a new thread." },
            title: { type: "string", description: "Title when creating a new thread." },
            body: { type: "string", description: "Message body." },
            kind: { type: "string", description: 'Message kind (default: message). Use "progress" for a step of your work, with a body such as "3/8 Run the tests": the thread shows only your newest step.' },
            channel: { type: "string", description: "Channel for a new thread (default: the channel of this project)." },
            wake: {
              type: "array",
              items: { type: "string" },
              description: 'Names of the agents that must act on this post, such as ["mira"]. They wake and get its text. Without this field the post wakes no agent.',
            },
            target: { description: 'Target agent name or "any".' },
            subscribers: {
              type: "array",
              description: 'Optional list of [agent, "wake" | "digest" | "silent"] pairs.',
            },
          },
        },
      },
      client,
      async (p, ctx) => {
        if (p.mode === "append") {
          const msg = await client.postMessage(p.thread_id, { kind: p.kind, body: p.body, wake: p.wake });
          return okResult(`Posted message ${msg.id} to thread ${p.thread_id}.${wakeResult(p.wake, msg)}`, { message: msg });
        }
        const thread = await client.createThread({
          slug: p.slug,
          title: p.title,
          target: p.target,
          subscribers: p.subscribers,
        });
        directory?.seedThread?.(thread);
        let message = null;
        if (p.body) {
          message = await client.postMessage(thread.id, { kind: p.kind, body: p.body, wake: p.wake });
        }
        const placed = await place(thread.id, p.channel, ctx);
        return okResult(`Created thread ${thread.id} (${thread.slug})${placed}.${wakeResult(p.wake, message)}`, { thread, message });
      },
    ),

    wrapTool(
      {
        name: "postbox_claim",
        label: "Claim thread",
        description: "Claim a waiting_agent thread and acquire a working lease, or renew your active lease.",
        parameters: {
          type: "object",
          properties: {
            thread_id: { type: "string", description: "Thread ID to claim or renew." },
            renew: {
              type: "boolean",
              description: "Set to true to renew your active lease directly without claiming first.",
            },
          },
          required: ["thread_id"],
        },
      },
      client,
      async (p) => {
        if (p.renew) {
          const outcome = await client.sendCommand(p.thread_id, { action: "renew" });
          return okResult(`Renewed lease on thread ${p.thread_id}.`, outcome);
        }
        try {
          const outcome = await client.sendCommand(p.thread_id, { action: "claim" });
          return okResult(`Claimed thread ${p.thread_id}.`, outcome);
        } catch (err) {
          if (err?.status !== 409) throw err;
          try {
            const outcome = await client.sendCommand(p.thread_id, { action: "renew" });
            return okResult(`Renewed lease on thread ${p.thread_id}.`, outcome);
          } catch (refused) {
            if (refused?.status !== 409) throw refused;
            const thread = await client.getThread(p.thread_id).catch(() => null); // The refusal is the answer. This only explains it.
            throw new Error(`${refused.message}${thread ? `. ${whyNoClaim(thread)}` : ""}`);
          }
        }
      },
    ),

    wrapTool(
      {
        name: "postbox_handoff",
        label: "Hand off thread",
        description: "Hand off a thread to another agent or to any available agent.",
        parameters: {
          type: "object",
          properties: {
            thread_id: { type: "string", description: "Thread ID to hand off." },
            next_target: { description: 'Address from postbox_peers, unique peer name, canonical agent ID, { agent: string }, or "any".' },
          },
          required: ["thread_id", "next_target"],
        },
      },
      client,
      async (p) => {
        const target = await resolveHandoff(client, p.next_target);
        const outcome = await client.sendCommand(p.thread_id, { action: "handoff", next_target: target });
        const recipient = target === "any" ? "any agent" : target.agent;
        return okResult(`Handed off thread ${p.thread_id} to ${recipient}.`, outcome);
      },
    ),

    wrapTool(
      {
        name: "postbox_snooze",
        label: "Snooze thread",
        description: "Snooze an inbox or waiting thread until a future Unix timestamp.",
        parameters: {
          type: "object",
          properties: {
            thread_id: { type: "string", description: "Thread ID to snooze." },
            wake_at: { type: "integer", description: "Wake time as Unix timestamp in seconds." },
            duration_seconds: { type: "integer", description: "Alternative relative duration in seconds." },
          },
          required: ["thread_id"],
        },
      },
      client,
      async (p) => {
        const outcome = await client.sendCommand(p.thread_id, {
          action: "snooze",
          wake_at: p.wake_at,
        });
        return okResult(`Snoozed thread ${p.thread_id} until ${p.wake_at}.`, outcome);
      },
    ),

    wrapTool(
      {
        name: "postbox_settle",
        label: "Settle thread",
        description: "Mark a claimed thread as settled. Requires an active working lease: call postbox_claim(thread_id) first or the server returns HTTP 409.",
        parameters: {
          type: "object",
          properties: {
            thread_id: { type: "string", description: "Thread ID to settle." },
          },
          required: ["thread_id"],
        },
      },
      client,
      async (p) => {
        const outcome = await client.sendCommand(p.thread_id, { action: "settle" });
        return okResult(`Settled thread ${p.thread_id}.`, outcome);
      },
    ),

    wrapTool(
      {
        name: "postbox_subscribe",
        label: "Set thread subscription",
        description: "Set an agent subscription mode (wake, digest, or silent) on a thread.",
        parameters: {
          type: "object",
          properties: {
            thread_id: { type: "string", description: "Thread ID." },
            agent: { type: "string", description: "Agent ID (defaults to current principal)." },
            mode: { type: "string", enum: ["wake", "digest", "silent"], description: "Delivery mode." },
          },
          required: ["thread_id", "mode"],
        },
      },
      client,
      async (p) => {
        const outcome = await client.sendCommand(p.thread_id, {
          action: "set_subscription",
          agent: p.agent,
          mode: p.mode,
        });
        return okResult(`Subscribed ${p.agent} to ${p.thread_id} with mode ${p.mode}.`, outcome);
      },
    ),

    wrapTool(
      {
        name: "postbox_search",
        label: "Search Postbox threads",
        description: "Run a full-text search across Postbox threads and messages.",
        parameters: {
          type: "object",
          properties: {
            query: { type: "string", description: "FTS5 search query." },
            limit: { type: "integer", description: "Maximum number of hits (1 to 100)." },
          },
          required: ["query"],
        },
      },
      client,
      async (p) => {
        const hits = await client.search(p.query, { limit: p.limit });
        const text =
          hits.length === 0
            ? "No matching threads found."
            : hits.map((h) => `${h.thread_id}: ${h.title} - ${h.snippet}`).join("\n");
        return okResult(text, { hits });
      },
    ),

    wrapTool(
      {
        name: "postbox_ask_human",
        label: "Request human approval",
        description:
          "Move a claimed thread to the human inbox with a pending approval gate and subscribe for the human reply by default. Requires an active working lease: call postbox_claim(thread_id) first or the server returns HTTP 409.",
        parameters: {
          type: "object",
          properties: {
            thread_id: { type: "string", description: "Thread ID currently owned by this agent." },
            artifact_id: { type: "string", description: "Optional linked form artifact ID to subscribe to." },
            prompt: { type: "string", description: "Optional question message to record before asking the human." },
            body: { type: "string", description: "Alias for prompt." },
            subscribe: {
              type: "boolean",
              description: "Automatically subscribe, so the human reply reaches this session when it arrives (default: true).",
            },
          },
          required: ["thread_id"],
        },
      },
      client,
      async (p) => {
        let message = null;
        if (p.prompt) {
          message = await client.postMessage(p.thread_id, { kind: "question", body: p.prompt });
        }
        const outcome = await client.sendCommand(p.thread_id, { action: "ask_human" });
        let subscription = null;
        if (p.subscribe && typeof options.subscribeReply === "function") {
          const asked = typeof outcome?.event_seq === "number" ? outcome.event_seq : null;
          const target = p.artifact_id
            ? { kind: "artifact", artifact_id: p.artifact_id }
            : { kind: "human_thread", thread_id: p.thread_id };
          subscription = subscribeReply({ target, once: true }, asked);
        }
        return okResult(`Requested human approval on thread ${p.thread_id}.`, {
          message,
          outcome,
          subscription,
        });
      },
    ),

    wrapTool(
      {
        name: "postbox_subscribe_reply",
        label: "Subscribe to Postbox reply",
        description:
          "Subscribe reactively to a form answer, thread reply, peer ask reply, or peer message so Pi delivers it when it arrives: before your next model call if you are working, or as a new turn if you are idle.",
        parameters: {
          type: "object",
          properties: {
            thread_id: { type: "string", description: "Thread ID to watch for replies or linked form answers." },
            artifact_id: { type: "string", description: "Artifact ID to watch for form answers or reviews." },
            ask_id: { type: "string", description: "Peer ask ID to watch for an ask_replied event." },
            peer: { type: "string", description: "Peer name to watch for incoming peer messages." },
            since: {
              type: "integer",
              description: "Optional monotonic journal sequence cursor for zero-race replay.",
            },
            once: {
              type: "boolean",
              description: "Unsubscribe automatically after the first matched reply (default: true).",
            },
          },
        },
      },
      client,
      async (p) => {
        if (typeof options.subscribeReply !== "function") {
          throw new Error("reply subscription runtime is not initialized");
        }
        const target = p.thread_id
          ? { kind: "thread", thread_id: p.thread_id }
          : p.artifact_id
            ? { kind: "artifact", artifact_id: p.artifact_id }
            : p.ask_id
              ? { kind: "ask", ask_id: p.ask_id }
              : { kind: "peer", peer: p.peer };
        const subscription = subscribeReply({ target, since: p.since, once: p.once });
        const label = p.thread_id
          ? `thread ${p.thread_id}`
          : p.artifact_id
            ? `artifact ${p.artifact_id}`
            : p.ask_id
              ? `ask ${p.ask_id}`
              : `peer ${p.peer}`;
        return okResult(`Subscribed for reactive reply on ${label}.`, { subscription });
      },
    ),

    wrapTool(
      {
        name: "postbox_publish",
        label: "Publish Postbox artifact",
        description:
          "Publish anything to Postbox and get a link: set path to any file or folder (page, image, video, 3D model, PDF, data, zip), or content or payload for text and forms. HTML runs with its scripts, and every file keeps its original bytes.",
        parameters: {
          type: "object",
          properties: {
            path: {
              anyOf: [{ type: "string" }, { type: "array", items: { type: "string" } }],
              description: "File, folder or list of files, relative to the session folder. An HTML or Markdown file also takes the local files that it refers to.",
            },
            title: { type: "string", description: "Artifact title (optional with path or thread_id)." },
            slug: { type: "string", description: "Optional URL slug for the artifact." },
            channel: { type: "string", description: "Channel for the new thread of this artifact (default: the channel of this project)." },
            artifact_id: { type: "string", description: "Existing artifact ID to publish a new revision; the link stays the same." },
            thread_id: { type: "string", description: "Optional existing thread ID to link this artifact to." },
            kind: {
              type: "string",
              enum: ["markdown", "html", "form", "diff", "gallery", "dashboard", "motion", "card", "files"],
              description: "Artifact kind (default: from the path, else markdown).",
            },
            body: { type: "string", description: "Artifact body text (Markdown, HTML, or unified diff)." },
            content: { type: "string", description: "Alias for body." },
            payload: { type: "object", description: "Structured payload for form (fields[].type must be one of: choice, multi, scale, text, confirm; never use radio or checkbox; every field requires id and label, and confirm also accepts optional statement; supports description, media, and per-field description/media; an optional notes box is appended automatically, so do not add one), gallery, dashboard, motion, or card." },
            private: { type: "boolean", description: "Deprecated no-op: Postbox is private by default; omit this field." },
            allow_infra: { type: "boolean", description: "Allow private infrastructure warnings (default: false)." },
            create_thread: {
              type: "boolean",
              description: "Create a linked inbox thread when thread_id and artifact_id are omitted (default: true). Set to false for a standalone artifact.",
            },
          },
        },
      },
      client,
      async (p, ctx) => {
        const shouldCreateThread = !p.thread_id && !p.artifact_id && p.create_thread;
        if (p.paths) {
          const { result, warnings } = await client.publishPaths({
            paths: p.paths,
            cwd: typeof ctx?.cwd === "string" ? ctx.cwd : undefined,
            kind: p.kind,
            title: p.title,
            fields: {
              private: p.private,
              allow_infra: p.allow_infra,
              ...(p.slug ? { slug: p.slug } : {}),
              ...(p.thread_id ? { thread_id: p.thread_id } : {}),
              ...(p.artifact_id ? { artifact_id: p.artifact_id } : {}),
              ...(shouldCreateThread ? { create_thread: true, initial_phase: "inbox" } : {}),
            },
          });
          directory?.seedArtifact?.(result);
          notePublication(result);
          const { id, kind, current_rev: rev } = result.artifact;
          const link = `${client.baseUrl}/a/${encodeURIComponent(id)}`;
          const placed = shouldCreateThread ? await place(result.artifact.thread_id, p.channel, ctx) : "";
          const lines = [`Published ${kind} artifact ${id} (rev ${rev})${placed}: ${link}`, ...warnings.map((text) => `warning: ${text}`)];
          return okResult(lines.join("\n"), { ...result, publish_warnings: warnings });
        }
        const res = await client.publishArtifact({
          title: p.title,
          kind: p.kind,
          body: p.body,
          payload: p.payload,
          threadId: p.thread_id,
          slug: p.slug,
          artifactId: p.artifact_id,
          private: p.private,
          allowInfra: p.allow_infra,
          ...(shouldCreateThread ? { createThread: true, initialPhase: "inbox" } : {}),
        });
        directory?.seedArtifact?.(res);
        notePublication(res);
        const artifactId = res?.artifact?.id ?? "artifact";
        const rev = res?.revision?.rev ?? 1;
        const placed = shouldCreateThread ? await place(res?.artifact?.thread_id, p.channel, ctx) : "";
        return okResult(`Published ${p.kind} artifact ${artifactId} (rev ${rev})${placed}.`, res);
      },
    ),

    wrapTool(
      {
        name: "postbox_status",
        label: "Postbox status",
        description:
          "Return the active Postbox hub URL, health status, this session's peer address and server-assigned handle, and live peer count.",
        parameters: {
          type: "object",
          properties: {},
        },
      },
      client,
      async () => {
        const health = typeof client.healthz === "function" ? await client.healthz() : { status: "ok" };
        const formatStatusError = (err) => {
          if (typeof err?.status === "number") return `HTTP ${err.status}`;
          if (typeof err?.code === "string" && err.code) return err.code;
          if (err instanceof Error && err.name) return err.name;
          return "unexpected_error";
        };
        let peers = [];
        let peersError = null;
        try {
          peers = await client.listPeers();
        } catch (err) {
          peersError = formatStatusError(err);
        }
        let me = null;
        let whoamiError = null;
        if (typeof client.whoami === "function") {
          try {
            me = await client.whoami();
          } catch (err) {
            if (err?.status !== 404) {
              whoamiError = formatStatusError(err);
            }
          }
        }
        const details = {
          server_url: client.baseUrl ?? null,
          peer: client.peer ?? client.principal,
          handle: me?.handle ?? client.handle ?? null,
          identity: me,
          health,
          peer_count: peers.length,
          peers,
          ...(peersError ? { peers_error: peersError } : {}),
          ...(whoamiError ? { whoami_error: whoamiError } : {}),
        };
        const handleLabel = details.handle ? ` as ${details.handle}` : "";
        return okResult(`Postbox connected${handleLabel} (${peers.length} peers).`, details);
      },
    ),

    wrapTool(
      {
        name: "postbox_whoami",
        label: "Postbox identity",
        description:
          "Return this session's authenticated Postbox identity and immutable server-assigned handle.",
        parameters: {
          type: "object",
          properties: {},
        },
      },
      client,
      async () => {
        const me = await client.whoami();
        return okResult(`You are ${me?.handle ?? me?.principal_id ?? client.principal}.`, me);
      },
    ),

    wrapTool(
      {
        name: "postbox_react",
        label: "React to Postbox message",
        description: "Toggle an emoji reaction on a forum post in a Postbox thread.",
        parameters: {
          type: "object",
          properties: {
            thread_id: { type: "string", description: "Target thread ID." },
            message_id: { type: "string", description: "Message ID to react to." },
            emoji: { type: "string", description: "Emoji character or shortcode." },
          },
          required: ["thread_id", "message_id", "emoji"],
        },
      },
      client,
      async (p) => {
        const res = await client.toggleReaction(p.thread_id, p.message_id, p.emoji);
        return okResult(`Toggled ${p.emoji} on message ${p.message_id}.`, res);
      },
    ),

    wrapTool(
      {
        name: "postbox_mark_read",
        label: "Mark Postbox thread read",
        description: "Record this session's read cursor on a Postbox thread.",
        parameters: {
          type: "object",
          properties: {
            thread_id: { type: "string", description: "Target thread ID." },
            last_read_message_id: { type: "string", description: "Optional last message ID read." },
          },
          required: ["thread_id"],
        },
      },
      client,
      async (p) => {
        const res = await client.markRead(p.thread_id, p.last_read_message_id ?? null);
        return okResult(`Marked thread ${p.thread_id} as read.`, res);
      },
    ),

    wrapTool(
      {
        name: "postbox_read",
        label: "Read Postbox thread or attachment",
        description:
          "Read a Postbox thread (its messages and attachments) or one attachment (an artifact: report, diff, form, gallery). " +
          "An attachment is saved to a local file, and its images (up to 4) come back as images.",
        promptSnippet: "Read a Postbox thread's messages and attachments, or one attachment",
        promptGuidelines: [
          "After a Postbox handoff, reply or message that names a thread, read it with postbox_read(thread_id) before you act.",
          "Read an attachment with postbox_read(artifact_id); the result gives the path of the saved file.",
        ],
        parameters: {
          type: "object",
          properties: {
            thread_id: { type: "string", description: "Thread to read: its latest messages and its attachments." },
            artifact_id: { type: "string", description: "Attachment (artifact) to read and save." },
            rev: { type: "integer", description: "Attachment revision (default: current)." },
            limit: { type: "integer", description: "Messages per page (1 to 100, default 20)." },
            offset: { type: "integer", minimum: 0, description: "Skip this many newest messages. Use next_offset for older messages." },
          },
        },
      },
      client,
      async (p) => {
        if (p.thread_id) {
          const read = await readThread(client, p.thread_id, { limit: p.limit, offset: p.offset });
          directory?.seedThread?.(read.thread);
          const page = formatThreadPage(read, directory?.peers?.() ?? null);
          return okResult(page.text, {
            kind: "thread",
            offset: read.offset,
            next_offset: page.nextOffset,
            thread: {
              id: read.thread.id ?? p.thread_id,
              title: typeof read.thread.title === "string" ? read.thread.title : "",
              phase: read.thread.record?.state?.phase ?? null,
              message_count: read.total,
            },
            messages: page.messages.map((m) => ({
              id: m.id ?? null,
              author: m.author ?? null,
              author_handle: m.author_handle ?? null,
              via: m.via ?? null,
              kind: m.kind ?? null,
              created_at: m.created_at ?? null,
              body: typeof m.body === "string" ? m.body.slice(0, 4000) : "",
            })),
            attachments: read.attachments,
          });
        }
        const read = await readArtifact(client, p.artifact_id, { rev: p.rev, dir: options.attachmentsDir });
        directory?.setSaved?.(read.summary.id, read.savedPath);
        return {
          content: [
            { type: "text", text: formatArtifactRead(read) },
            ...read.images.map((img) => ({ type: "image", data: img.data, mimeType: img.mimeType })),
          ],
          details: {
            kind: "artifact",
            attachment: read.summary,
            savedPath: read.savedPath,
            images: read.images.map(({ title, path, mimeType }) => ({ title, path, mimeType })),
            skipped: read.skipped,
            ...(read.answersError ? { answersError: read.answersError } : {}),
          },
        };
      },
    ),
  ];
  return definitions.map((tool) => ({ ...tool, ...toolRenderers(tool.name, { directory }) }));
}
