/**
 * What the transcript knows about threads and attachments, by id: a thread's
 * title and latest post, its attachments with type and size. Rows look these
 * up while they draw; a miss starts one fetch and the row draws ids until it
 * lands. Each entry has one closed lifecycle, changed only by
 * `transitionEntry`: Loading -> Ready | Failed, and a stale Ready or an old
 * Failed entry loads again.
 */
import { attachmentSummary } from "./attachments.mjs";
import { flatText, isWebUrl } from "./render_text.mjs";

export const READY_MS = 60_000;
export const RETRY_MS = 30_000;
export const MAX_ENTRIES = 500;
/** Attachments of one thread that get their size and images fetched. */
export const MAX_DETAILED = 8;

/**
 * @typedef {{ phase: "Loading", value?: unknown } | { phase: "Ready", value: unknown, at: number } | { phase: "Failed", at: number, value?: unknown }} Entry
 * @param {Entry | undefined} entry
 * @param {{ type: "fetch" } | { type: "loaded", value: unknown } | { type: "failed" } | { type: "seed", value: unknown } | { type: "stale" }} event
 * @param {number} now
 * @returns {Entry | undefined}
 */
export function transitionEntry(entry, event, now) {
  switch (event.type) {
    case "fetch":
      if (!entry) return { phase: "Loading" };
      if (entry.phase === "Ready" && now - entry.at >= READY_MS) return { phase: "Loading", value: entry.value };
      if (entry.phase === "Failed" && now - entry.at >= RETRY_MS) return { phase: "Loading", value: entry.value };
      return entry;
    case "loaded":
      return entry?.phase === "Loading" ? { phase: "Ready", value: event.value, at: now } : entry;
    case "failed":
      return entry?.phase === "Loading" ? { phase: "Failed", at: now, ...(entry.value !== undefined ? { value: entry.value } : {}) } : entry;
    case "seed":
      return { phase: "Ready", value: event.value, at: now };
    case "stale":
      return entry?.phase === "Ready" ? { phase: "Ready", value: entry.value, at: -Infinity } : entry;
    default:
      return entry;
  }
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
 * @param {{ now?: () => number, onChange?: () => void }} [opts]
 */
export function createDirectory(client, opts = {}) {
  const now = opts.now ?? Date.now;
  /** @type {Map<string, Entry>} */
  const entries = new Map();
  const saved = new Map();
  let version = 0;
  const changed = () => {
    version += 1;
    try {
      opts.onChange?.();
    } catch {
      // A redraw request must never break a fetch.
    }
  };
  const apply = (key, event) => {
    const next = transitionEntry(entries.get(key), event, now());
    if (next === undefined) entries.delete(key);
    else {
      entries.delete(key);
      entries.set(key, next);
    }
    while (entries.size > MAX_ENTRIES) entries.delete(entries.keys().next().value);
    return next;
  };
  const get = (key, fetcher) => {
    const before = entries.get(key);
    const after = apply(key, { type: "fetch" });
    if (after?.phase === "Loading" && before !== after && fetcher) {
      Promise.resolve()
        .then(fetcher)
        .then((value) => apply(key, { type: "loaded", value }), () => apply(key, { type: "failed" }))
        .then(changed, changed);
    }
    return after?.value;
  };
  const canFetch = (name) => typeof client?.[name] === "function";
  const withSaved = (att) => (att && saved.has(att.id) ? { ...att, savedPath: saved.get(att.id) } : att);

  const loadAttachments = async (threadId) => {
    const list = await client.listThreadArtifacts(threadId);
    const summaries = list.map(attachmentSummary).filter(Boolean);
    const detailed = await Promise.all(summaries.map(async (s, i) => {
      if (i >= MAX_DETAILED || !canFetch("getArtifact")) return s;
      try {
        const full = attachmentSummary(await client.getArtifact(s.id));
        if (full) apply(`r:${s.id}`, { type: "seed", value: full });
        return full ?? s;
      } catch {
        return s;
      }
    }));
    return detailed;
  };

  return {
    get version() {
      return version;
    },
    thread(id) {
      if (typeof id !== "string" || !id) return undefined;
      return get(`t:${id}`, canFetch("getThread") ? async () => threadInfo(await client.getThread(id)) : null);
    },
    attachments(threadId) {
      if (typeof threadId !== "string" || !threadId) return undefined;
      const list = get(`a:${threadId}`, canFetch("listThreadArtifacts") ? () => loadAttachments(threadId) : null);
      return Array.isArray(list) ? list.map(withSaved) : undefined;
    },
    artifact(id) {
      if (typeof id !== "string" || !id) return undefined;
      return withSaved(get(`r:${id}`, canFetch("getArtifact") ? async () => attachmentSummary(await client.getArtifact(id)) : null));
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
