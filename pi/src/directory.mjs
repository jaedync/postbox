/**
 * What the transcript knows about threads and attachments, by id: a thread's
 * title and latest post, its attachments with type and size. Rows look these
 * up while they draw; a miss starts one fetch and the row draws ids until it
 * lands. Each entry has one closed lifecycle, changed only by
 * `transitionEntry`:
 *
 *   (none) --read--> Loading --loaded--> Ready --old or news--> Outdated --read--> Loading
 *   Loading --news--> LoadingOutdated --loaded--> Outdated (shown once, loaded again on the next read)
 *   Loading | LoadingOutdated --failed--> Failed --read after RETRY_MS--> Loading
 *
 * Eviction removes the entry read longest ago, and only above MAX_ENTRIES.
 * It does not depend on how often Pi redraws: a transcript with fewer
 * entries than the cap never refetches because of eviction. A transcript
 * that reads more than MAX_ENTRIES ids in one pass would refetch each pass.
 */
import { attachmentSummary } from "./attachments.mjs";
import { flatText, isWebUrl } from "./render_text.mjs";

/** A Ready entry is read again after this long. News marks it Outdated sooner. */
export const READY_MS = 10 * 60_000;
export const RETRY_MS = 30_000;
/** The peer list is read again after this long, so a new label or a name clash shows soon. */
export const PEERS_MS = 30_000;
export const MAX_ENTRIES = 5000;
/** Hub requests in flight at once. A resumed session with many threads queues the rest. */
export const MAX_PARALLEL = 6;

/**
 * @typedef {{ phase: "Loading", value?: unknown }
 *   | { phase: "LoadingOutdated", value?: unknown }
 *   | { phase: "Ready", value: unknown, at: number }
 *   | { phase: "Outdated", value: unknown }
 *   | { phase: "Failed", at: number, error: string, value?: unknown }} Entry
 * @param {Entry | undefined} entry
 * @param {{ type: "fetch" } | { type: "loaded", value: unknown } | { type: "failed", error?: string } | { type: "seed", value: unknown } | { type: "stale" }} event
 * @param {number} now
 * @returns {Entry | undefined}
 */
export function transitionEntry(entry, event, now) {
  const loading = entry?.phase === "Loading" || entry?.phase === "LoadingOutdated";
  switch (event.type) {
    case "fetch":
      if (!entry) return { phase: "Loading" };
      if (entry.phase === "Outdated") return { phase: "Loading", value: entry.value };
      if (entry.phase === "Ready" && now - entry.at >= READY_MS) return { phase: "Loading", value: entry.value };
      if (entry.phase === "Failed" && now - entry.at >= RETRY_MS) return { phase: "Loading", value: entry.value };
      return entry;
    case "loaded":
      if (!loading) return entry;
      return entry.phase === "LoadingOutdated" ? { phase: "Outdated", value: event.value } : { phase: "Ready", value: event.value, at: now };
    case "failed":
      return loading
        ? { phase: "Failed", at: now, error: String(event.error ?? "failed"), ...(entry.value !== undefined ? { value: entry.value } : {}) }
        : entry;
    case "seed":
      return { phase: "Ready", value: event.value, at: now };
    case "stale":
      if (entry?.phase === "Ready") return { phase: "Outdated", value: entry.value };
      if (entry?.phase === "Loading") return { ...entry, phase: "LoadingOutdated" };
      return entry;
    default:
      return entry;
  }
}

/** One peer as the name rule needs it. A socket peer is "idle" until its first heartbeat: it is online. */
function peerInfo(p) {
  const address = flatText(p.address ?? (p.name && p.machine && !String(p.name).includes("@") ? `${p.name}@${p.machine}` : p.name ?? p.id));
  const status = flatText(p.status);
  return {
    address,
    handle: flatText(p.handle),
    label: flatText(p.label),
    status: status === "idle" ? "online" : status,
  };
}

function threadInfo(t) {
  if (!t || typeof t !== "object") return undefined;
  return {
    title: flatText(t.title),
    slug: flatText(t.slug),
    phase: flatText(t.record?.state?.phase),
    last_message_preview: typeof t.last_message_preview === "string" ? t.last_message_preview : "",
    message_count: Number.isSafeInteger(t.message_count) ? t.message_count : null,
  };
}

/**
 * @param {any} client
 * @param {{ now?: () => number }} [opts]
 */
export function createDirectory(client, opts = {}) {
  const now = opts.now ?? Date.now;
  /** @type {Map<string, Entry>} Oldest read first. */
  const entries = new Map();
  const saved = new Map();
  let version = 0;
  // One queue for every hub request this directory makes: each call holds a slot only while it runs.
  let active = 0;
  const waiting = [];
  const pump = () => {
    while (active < MAX_PARALLEL && waiting.length) {
      const { fn, resolve, reject } = waiting.shift();
      active += 1;
      Promise.resolve()
        .then(fn)
        .then(resolve, reject)
        .finally(() => {
          active -= 1;
          pump();
        });
    }
  };
  /** @template T @param {() => Promise<T>} fn @returns {Promise<T>} */
  const queued = (fn) => new Promise((resolve, reject) => {
    waiting.push({ fn, resolve, reject });
    pump();
  });
  const call = (name, ...args) => queued(() => client[name](...args));
  const changed = () => {
    version += 1;
  };
  const apply = (key, event, { touch = false } = {}) => {
    const before = entries.get(key);
    const next = transitionEntry(before, event, now());
    if (next === undefined) entries.delete(key);
    else if (touch || before === undefined) {
      // A read moves the entry to the end; the first key is the one read longest ago.
      entries.delete(key);
      entries.set(key, next);
    } else entries.set(key, next);
    while (entries.size > MAX_ENTRIES) entries.delete(entries.keys().next().value);
    return next;
  };
  const get = (key, fetcher) => {
    const before = entries.get(key);
    const after = apply(key, { type: "fetch" }, { touch: true });
    if (after?.phase === "Loading" && before !== after && fetcher) {
      Promise.resolve()
        .then(fetcher)
        .then((value) => apply(key, { type: "loaded", value }), (err) => apply(key, { type: "failed", error: err instanceof Error ? err.message : String(err) }))
        .then(changed, changed);
    }
    return after?.value;
  };
  const canFetch = (name) => typeof client?.[name] === "function";
  const withSaved = (att) => (att && saved.has(att.id) ? { ...att, savedPath: saved.get(att.id) } : att);
  const withCachedDetail = (att) => {
    if (!att) return att;
    const cached = entries.get(`r:${att.id}`)?.value;
    return withSaved(cached ? { ...att, ...cached } : att);
  };

  // Use list metadata only: never download full artifact revisions solely to compute sizes.
  const loadAttachments = async (threadId) => {
    const list = await call("listThreadArtifacts", threadId);
    return (Array.isArray(list) ? list : []).map(attachmentSummary).filter(Boolean);
  };

  return {
    get version() {
      return version;
    },
    /** Why the last fetch of a thread or an artifact failed, or null. */
    failure(kind, id) {
      const entry = entries.get(`${kind === "thread" ? "t" : kind === "attachments" ? "a" : "r"}:${id}`);
      return entry?.phase === "Failed" ? entry.error : null;
    },
    thread(id) {
      if (typeof id !== "string" || !id) return undefined;
      return get(`t:${id}`, canFetch("getThread") ? async () => threadInfo(await call("getThread", id)) : null);
    },
    attachments(threadId) {
      if (typeof threadId !== "string" || !threadId) return undefined;
      const list = get(`a:${threadId}`, canFetch("listThreadArtifacts") ? () => loadAttachments(threadId) : null);
      return Array.isArray(list) ? list.map(withCachedDetail) : undefined;
    },
    artifact(id) {
      if (typeof id !== "string" || !id) return undefined;
      return withSaved(get(`r:${id}`, canFetch("getArtifact") ? async () => attachmentSummary(await call("getArtifact", id)) : null));
    },
    /** The peer list for the name rule (peer_names.mjs), or null until a read lands. */
    peers() {
      const key = "p:";
      const entry = entries.get(key);
      if (entry?.phase === "Ready" && now() - entry.at >= PEERS_MS) apply(key, { type: "stale" });
      const list = get(key, canFetch("listPeers") ? async () => {
        const raw = await call("listPeers");
        return (Array.isArray(raw) ? raw : []).filter((p) => p && typeof p === "object").map(peerInfo);
      } : null);
      return Array.isArray(list) ? list : null;
    },
    webUrl(routePath) {
      const base = typeof client?.baseUrl === "string" ? client.baseUrl.replace(/\/+$/, "") : "";
      return isWebUrl(base) && typeof routePath === "string" && routePath.startsWith("/") ? base + routePath : null;
    },
    /** A thread got news: its attachments may have changed. */
    touchThread(id) {
      if (typeof id !== "string") return;
      apply(`a:${id}`, { type: "stale" });
      apply(`t:${id}`, { type: "stale" });
    },
    seedThread(t) {
      if (t && typeof t.id === "string") {
        apply(`t:${t.id}`, { type: "seed", value: threadInfo(t) });
        changed();
      }
    },
    seedArtifact(fetchedOrRecord) {
      const s = attachmentSummary(fetchedOrRecord);
      if (!s) return;
      apply(`r:${s.id}`, { type: "seed", value: s });
      if (s.thread_id) apply(`a:${s.thread_id}`, { type: "stale" });
      changed();
    },
    setSaved(artifactId, filePath) {
      if (typeof artifactId === "string" && typeof filePath === "string") {
        saved.set(artifactId, filePath);
        if (saved.size > MAX_ENTRIES) saved.delete(saved.keys().next().value);
        changed();
      }
    },
  };
}
