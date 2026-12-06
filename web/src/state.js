// Explicit closed UI state machine for Postbox Web PWA.
// All view, calm watercolor, sync, and notice lifecycles use tagged unions.

export const BUCKETS = Object.freeze(["inbox", "working", "snoozed", "settled"]);
export const THEMES = Object.freeze(["system", "light", "dark"]);

const BUCKET_SET = new Set(BUCKETS);
const THEME_SET = new Set(THEMES);

export function createInitialState(overrides = {}) {
  const theme = THEME_SET.has(overrides.theme) ? overrides.theme : "system";
  return {
    view: { tag: "Queue", bucket: "inbox" },
    lastBucket: "inbox",
    calm: { tag: "Hidden" },
    sync: { tag: "Idle" },
    notice: { tag: "None" },
    drawerOpen: false,
    theme,
    threads: [],
    selectedIndex: 0,
    searchResults: [],
    demoMode: Boolean(overrides.demoMode),
  };
}

export function syncDisplayOf(sync) {
  switch (sync?.tag) {
    case "AuthRequired":
      return { visible: true, attr: "auth", text: "Sign in required" };
    case "Offline":
      return { visible: true, attr: "offline", text: "Offline: changes will not save" };
    case "Reconnecting":
      return { visible: true, attr: "reconnecting", text: "Reconnecting..." };
    case "Error":
      return {
        visible: true,
        attr: "error",
        text: sync.error ? `Sync error: ${sync.error}` : "Sync error",
      };
    case "Live":
      return { visible: false, attr: "live", text: "" };
    case "Connecting":
      return { visible: false, attr: "connecting", text: "" };
    default:
      return { visible: false, attr: "idle", text: "" };
  }
}

export function bucketOfThread(thread) {
  const phase = thread?.record?.state?.phase;
  switch (phase) {
    case "inbox":
      return "inbox";
    case "working":
    case "waiting_agent":
      return "working";
    case "snoozed":
      return "snoozed";
    case "settled":
      return "settled";
    default:
      return "inbox";
  }
}

export function bucketCounts(threads) {
  const counts = { inbox: 0, working: 0, snoozed: 0, settled: 0 };
  for (const thread of threads) {
    counts[bucketOfThread(thread)] += 1;
  }
  return counts;
}

export function visibleThreads(state) {
  const bucket = state.view.tag === "Queue" ? state.view.bucket : state.lastBucket;
  return state.threads
    .filter((t) => bucketOfThread(t) === bucket)
    .sort((a, b) => (b.updated_at || 0) - (a.updated_at || 0));
}

function clampIndex(index, length) {
  if (length <= 0) return 0;
  return Math.max(0, Math.min(index, length - 1));
}

function updateThreadById(threads, id, updater) {
  return threads.map((t) => (t.id === id ? updater(t) : t));
}

export function reduce(state, action) {
  if (!action || typeof action.type !== "string") return state;

  switch (action.type) {
    case "THREADS_LOADED": {
      const prevById = new Map(state.threads.map((t) => [t.id, t]));
      const threads = Array.isArray(action.threads)
        ? action.threads.map((incoming) => {
            const prev = prevById.get(incoming.id);
            if (!prev) return incoming;
            return {
              ...incoming,
              artifact_id: incoming.artifact_id ?? prev.artifact_id,
              artifact: incoming.artifact ?? prev.artifact,
              messages: incoming.messages ?? prev.messages,
            };
          })
        : [];
      const next = {
        ...state,
        threads,
        sync: state.sync.tag === "AuthRequired" ? { tag: "Idle" } : state.sync,
      };
      const list = visibleThreads(next);
      return { ...next, selectedIndex: clampIndex(state.selectedIndex, list.length) };
    }

    case "THREAD_UPSERT": {
      if (!action.thread?.id) return state;
      const exists = state.threads.some((t) => t.id === action.thread.id);
      const threads = exists
        ? updateThreadById(state.threads, action.thread.id, () => action.thread)
        : [action.thread, ...state.threads];
      const next = { ...state, threads };
      return { ...next, selectedIndex: clampIndex(state.selectedIndex, visibleThreads(next).length) };
    }

    case "THREAD_PHASE_CHANGED": {
      const threads = updateThreadById(state.threads, action.id, (t) => ({
        ...t,
        updated_at: action.updatedAt ?? Math.floor(Date.now() / 1000),
        record: {
          ...t.record,
          state: action.state,
          approval: action.approval ?? t.record?.approval ?? { pending: false, approved_by: null },
        },
      }));
      const next = {
        ...state,
        threads,
        sync: state.sync.tag === "AuthRequired" ? { tag: "Idle" } : state.sync,
      };
      const list = visibleThreads(next);
      return { ...next, selectedIndex: clampIndex(state.selectedIndex, list.length) };
    }

    case "NAVIGATE_BUCKET": {
      if (!BUCKET_SET.has(action.bucket)) return state;
      return {
        ...state,
        view: { tag: "Queue", bucket: action.bucket },
        lastBucket: action.bucket,
        drawerOpen: false,
        selectedIndex: 0,
      };
    }

    case "OPEN_THREAD": {
      if (!action.id) return state;
      return {
        ...state,
        view: { tag: "Thread", id: action.id },
        drawerOpen: false,
      };
    }

    case "OPEN_SEARCH": {
      return {
        ...state,
        view: { tag: "Search", query: typeof action.query === "string" ? action.query : "" },
        drawerOpen: false,
      };
    }

    case "SEARCH_QUERY_CHANGED": {
      if (state.view.tag !== "Search") return state;
      return {
        ...state,
        view: { tag: "Search", query: typeof action.query === "string" ? action.query : "" },
      };
    }

    case "SEARCH_RESULTS_LOADED": {
      return {
        ...state,
        searchResults: Array.isArray(action.results) ? [...action.results] : [],
      };
    }

    case "OPEN_SETTINGS": {
      return {
        ...state,
        view: { tag: "Settings" },
        drawerOpen: false,
      };
    }

    case "CLOSE_OR_BACK": {
      if (state.drawerOpen) {
        return { ...state, drawerOpen: false };
      }
      if (state.view.tag !== "Queue") {
        return {
          ...state,
          view: { tag: "Queue", bucket: state.lastBucket },
          drawerOpen: false,
        };
      }
      return state;
    }

    case "MOVE_SELECTION": {
      if (state.view.tag !== "Queue") return state;
      const list = visibleThreads(state);
      return {
        ...state,
        selectedIndex: clampIndex(state.selectedIndex + (action.delta || 0), list.length),
      };
    }

    case "SET_SELECTION": {
      if (state.view.tag !== "Queue") return state;
      const list = visibleThreads(state);
      return {
        ...state,
        selectedIndex: clampIndex(action.index || 0, list.length),
      };
    }

    case "DRAWER_TOGGLE":
      return { ...state, drawerOpen: !state.drawerOpen };

    case "DRAWER_CLOSE":
      return state.drawerOpen ? { ...state, drawerOpen: false } : state;

    case "SET_THEME": {
      if (!THEME_SET.has(action.theme)) return state;
      return { ...state, theme: action.theme };
    }

    case "CALM_LOADING":
      return { ...state, calm: { tag: "Loading", painting: action.painting } };

    case "CALM_READY":
      return { ...state, calm: { tag: "Ready", painting: action.painting } };

    case "CALM_FALLBACK":
      return { ...state, calm: { tag: "Fallback", painting: action.painting } };

    case "CALM_HIDE":
      return state.calm.tag === "Hidden" ? state : { ...state, calm: { tag: "Hidden" } };

    case "SYNC_IDLE":
      return { ...state, sync: { tag: "Idle" } };

    case "SYNC_CONNECTING":
      return {
        ...state,
        sync:
          state.sync.tag === "Offline" || state.sync.tag === "Error" || state.sync.tag === "Live"
            ? { tag: "Reconnecting" }
            : { tag: "Connecting" },
      };

    case "SYNC_RECONNECTING":
      return { ...state, sync: { tag: "Reconnecting" } };

    case "SYNC_LIVE":
      return { ...state, sync: { tag: "Live", cursor: Number(action.cursor) || 0 } };

    case "SYNC_AUTH_REQUIRED":
      return { ...state, sync: { tag: "AuthRequired" } };

    case "SYNC_OFFLINE":
      return { ...state, sync: { tag: "Offline", error: String(action.error || "offline") } };

    case "SYNC_ERROR":
      return { ...state, sync: { tag: "Error", error: String(action.error || "sync error") } };

    case "NOTICE_INFO":
      return { ...state, notice: { tag: "Info", text: String(action.text || "") } };

    case "NOTICE_ERROR":
      return { ...state, notice: { tag: "Error", text: String(action.text || "") } };

    case "NOTICE_CLEAR":
      return state.notice.tag === "None" ? state : { ...state, notice: { tag: "None" } };

    default:
      return state;
  }
}

export function mapKeyToAction(state, keyEvent) {
  if (!keyEvent || keyEvent.metaKey || keyEvent.ctrlKey || keyEvent.altKey) {
    return null;
  }
  const key = keyEvent.key;
  if (key === "Escape") {
    return { type: "CLOSE_OR_BACK" };
  }
  if (keyEvent.inEditable) {
    return null;
  }
  if (key === "/") {
    return { type: "OPEN_SEARCH", query: "" };
  }

  if (state.view.tag === "Queue") {
    const list = visibleThreads(state);
    const active = list[state.selectedIndex] || null;
    if (key === "j") return { type: "MOVE_SELECTION", delta: 1 };
    if (key === "k") return { type: "MOVE_SELECTION", delta: -1 };
    if (key === "Enter" && active) return { type: "OPEN_THREAD", id: active.id };
    if (key === "c" && active) return { type: "COMMAND_THREAD", id: active.id, action: "claim" };
    if (key === "s" && active) return { type: "COMMAND_THREAD", id: active.id, action: "snooze" };
    if (key === "e" && active) return { type: "COMMAND_THREAD", id: active.id, action: "settle" };
    return null;
  }

  if (state.view.tag === "Thread") {
    if (key === "c") return { type: "COMMAND_THREAD", id: state.view.id, action: "claim" };
    if (key === "s") return { type: "COMMAND_THREAD", id: state.view.id, action: "snooze" };
    if (key === "e") return { type: "COMMAND_THREAD", id: state.view.id, action: "settle" };
  }

  return null;
}
