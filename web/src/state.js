// Explicit closed UI state machine for Postbox Web PWA (Mail + Interactive Agents Workspace).
// All view, mail filter, agents mode, calm watercolor, sync, palette, afterSend, and notice lifecycles use tagged unions.


import { validLinkId } from './post-links.js';

/** What an artifact is, in the order of the library. The hub uses the same names. */
export const LIBRARY_TYPES = Object.freeze(['document', 'page', 'form', 'image', 'video', 'audio', 'model', 'data', 'diff', 'other']);
export const MAIL_FILTERS = Object.freeze(["inbox", "artifacts", "snoozed", "all", "trash"]);
export const HUMAN_BUCKETS = MAIL_FILTERS;
export const AGENT_BUCKETS = Object.freeze(["working", "waiting_agent"]);
export const BUCKETS = Object.freeze([
  "inbox",
  "all",
  "working",
  "waiting_agent",
  "snoozed",
  "settled",
  "trash",
]);
export const AGENTS_MODES = Object.freeze(["conversations", "feed"]);
export const TOPIC_FILTERS = Object.freeze({
  all: 'All conversations', following: 'Following', unread: 'Unread',
  unassigned: 'Needs an owner', direct: 'Direct messages',
});
export const THEMES = Object.freeze(["system", "light", "dark"]);
export const MIN_LIST_WIDTH = 260;
export const MAX_LIST_WIDTH = 520;
export const DEFAULT_LIST_WIDTH = 360;

const MAIL_FILTER_SET = new Set(MAIL_FILTERS);
const AGENTS_MODE_SET = new Set(AGENTS_MODES);
const THEME_SET = new Set(THEMES);

export function clampListWidth(width) {
  const num = Number(width);
  if (!Number.isFinite(num)) return DEFAULT_LIST_WIDTH;
  return Math.round(Math.max(MIN_LIST_WIDTH, Math.min(MAX_LIST_WIDTH, num)));
}

// Two posts can share an updated_at second. A newer local reaction also changes
// the message array without changing the count. Both views share that array.
export function acceptsTimeline(expected, latest, messages) {
  return !!expected && !!latest && expected.id === latest.id && Array.isArray(messages) &&
    latest.updated_at === expected.updated_at && latest.message_count === expected.message_count &&
    latest.messages === expected.messages && messages.length >= (latest.message_count ?? 0) &&
    messages.length >= (latest.messages?.length ?? 0);
}

const CURRENT_TIMELINE = Object.freeze({ tag: 'Current' });

/**
 * The loaded posts of a thread against the hub: Current, or Stale after a change that the post count does not show,
 * such as a reaction or a read mark. Each change makes a new Stale object. So the answer to a request ends it only when
 * the request started after the last change (`asked` is the state at that start).
 */
export function transitionTimeline(timeline, event) {
  switch (event.type) {
    case 'CHANGED':
      return { tag: 'Stale' };
    case 'LOADED':
      return timeline === event.asked ? CURRENT_TIMELINE : timeline;
    default:
      throw new Error(`Unknown timeline event: ${event.type}`);
  }
}

export const timelineOf = (state, threadId) => state.timelines[threadId] ?? CURRENT_TIMELINE;

const NO_REFRESH = Object.freeze({ tag: 'Idle' });

/**
 * The refresh that follows live events: Idle, Scheduled (its timer runs) or HeldBySubmit (a form answer is on its way,
 * and a new list would take its form away). `scope.activity`: the agents and their activity change too.
 */
export function transitionLiveRefresh(refresh, event) {
  const scope = { activity: Boolean(refresh.scope?.activity || event.activity) };
  switch (event.type) {
    case 'CHANGED':
      return { tag: event.submitting ? 'HeldBySubmit' : 'Scheduled', scope };
    case 'DUE':
      if (refresh.tag !== 'Scheduled') return refresh;
      return event.submitting ? { tag: 'HeldBySubmit', scope } : NO_REFRESH;
    // A new list covers the events before it.
    case 'LIST_STARTED':
      return refresh.tag === 'Scheduled' ? NO_REFRESH : refresh;
    // The answer to a list came during a submit, so the page dropped it.
    case 'LIST_DROPPED':
      return { tag: 'HeldBySubmit', scope };
    case 'SUBMITS_ENDED':
      return refresh.tag === 'HeldBySubmit' ? NO_REFRESH : refresh;
    case 'STOPPED':
      return NO_REFRESH;
    default:
      throw new Error(`Unknown live refresh event: ${event.type}`);
  }
}

const LIVE_REFRESH_MS = 120;

/** One timer collects the live events of a moment. `run` gets the scope of all of them. */
export function createLiveRefresh({
  isSubmitting,
  run,
  setTimer = (fn, ms) => globalThis.setTimeout(fn, ms),
  clearTimer = (id) => globalThis.clearTimeout(id),
}) {
  let refresh = NO_REFRESH;
  let timer = null;
  /** Returns the scope that the caller must refresh now, or null. */
  function move(event) {
    const before = refresh;
    refresh = transitionLiveRefresh(before, event);
    if (refresh.tag === 'Scheduled') timer ??= setTimer(due, LIVE_REFRESH_MS);
    else if (timer !== null) {
      clearTimer(timer);
      timer = null;
    }
    return refresh.tag === 'Idle' && before.tag !== 'Idle' ? before.scope : null;
  }
  function due() {
    timer = null;
    const scope = move({ type: 'DUE', submitting: isSubmitting() });
    if (scope) run(scope);
  }
  return {
    changed: (activity) => void move({ type: 'CHANGED', activity, submitting: isSubmitting() }),
    listStarted: () => move({ type: 'LIST_STARTED' }),
    listDropped: (activity) => void move({ type: 'LIST_DROPPED', activity }),
    submitsEnded: () => move({ type: 'SUBMITS_ENDED' }),
    stop: () => void move({ type: 'STOPPED' }),
  };
}

export function viewportForWidth(width = 768) {
  return width >= 1024 ? "split" : width >= 768 ? "tablet" : "phone";
}

export function normalizeMailFilter(filter) {
  return MAIL_FILTER_SET.has(filter) ? filter : null;
}

export function parseMailHash(hash) {
  const match = /^#\/?mail\/([a-z]+)$/.exec(hash);
  return normalizeMailFilter(match?.[1]);
}

export function formatDeliveryStatus(delivery) {
  if (!delivery || typeof delivery !== "object" || !delivery.stage) return null;
  switch (delivery.stage) {
    case "waiting_human":
      return { stage: "waiting_human", label: "Waiting on you", tone: "human" };
    case "sent":
      return { stage: "sent", label: "Sent, waiting for agent", tone: "pending" };
    case "delivered": {
      const handle = delivery.delivered_to_handle || delivery.handle || "";
      return {
        stage: "delivered",
        label: handle ? `Delivered to ${handle}` : "Delivered to agent",
        tone: "agent",
      };
    }
    case "picked_up": {
      const handle = delivery.picked_up_by_handle || delivery.handle || "";
      return {
        stage: "picked_up",
        label: handle ? `Picked up by ${handle}` : "Picked up by agent",
        tone: "ok",
      };
    }
    default:
      return null;
  }
}

export function heldThreadId(state) {
  const after = state?.afterSend;
  return after?.tag === "Holding" ? after.threadId : null;
}

export function transitionAfterSend(current, action) {
  const cur =
    current && typeof current === "object" && typeof current.tag === "string"
      ? current
      : { tag: "Idle" };
  if (!action || typeof action.type !== "string") return cur;

  switch (action.type) {
    case "AFTER_SEND_HOLD": {
      const threadId = typeof action.threadId === "string" ? action.threadId.trim() : "";
      if (!threadId) return cur;
      const submittedAt = Number.isFinite(Number(action.submittedAt))
        ? Number(action.submittedAt)
        : Date.now();
      return { tag: "Holding", threadId, submittedAt };
    }

    case "AFTER_SEND_RELEASE": {
      if (cur.tag !== "Holding") return cur;
      if (action.threadId && cur.threadId !== action.threadId) return cur;
      return { tag: "Idle" };
    }
    case "AFTER_SEND_CLEAR": {
      if (cur.tag === "Idle") return cur;
      if (action.threadId && cur.threadId !== action.threadId) return cur;
      return { tag: "Idle" };
    }
    default:
      return cur;
  }
}

const UNKNOWN_PASSWORD_STATUS = {
  passwordSource: "unknown",
  passwordConfigured: true,
  passwordlessLan: false,
  canRemovePassword: false,
};

const NONE_LEAVING = Object.freeze({});

export function createInitialState(overrides = {}) {
  const theme = THEME_SET.has(overrides.theme) ? overrides.theme : "system";
  const filter = normalizeMailFilter(overrides.mailFilter) ?? 'inbox';
  return {
    view: { tag: "Mail", filter },
    viewport: viewportForWidth(overrides.viewportWidth),
    lastMailFilter: filter,
    artifactReads: { tag: "Idle" },
    agentsMode: "conversations",
    topicFilter: 'all',
    agentsFilterHandle: null,
    agentsSelectedConversation: null,
    highlightedAgent: null,
    calm: { tag: "Hidden" },
    sync: { tag: "Idle" },
    signInPending: false,
    afterSend: { tag: "Idle" },
    linkHold: { tag: 'None' },
    // The thread that the reader chose since the page load: see chosenThreadId.
    chosen: null,
    // Changes with each reset or change of the chosen thread (advanceToken).
    chosenSerial: 0,
    // The topics that the reader sent away, until the hub answers: see transitionLeaving.
    leaving: NONE_LEAVING,
    notice: { tag: "None" },
    palette: { tag: "Closed" },
    drawerOpen: false,
    theme,
    themePreset: typeof overrides.themePreset === "string" && overrides.themePreset.trim()
      ? overrides.themePreset.trim()
      : "letterpress",
    customTheme: overrides.customTheme || null,
    listWidth: clampListWidth(overrides.listWidth),
    viewer: null,
    isDefaultPassword: false,
    ...UNKNOWN_PASSWORD_STATUS,
    peers: [],
    peersLoaded: false,
    activity: [],
    threads: [],
    trashedThreads: [],
    timelines: {},
    selectedIndex: 0,
    activeThreadId: null,
    selectedIds: [],
    bulkMode: { tag: "Off" },
    lastSearch: { tag: "Search", phase: "Idle", query: "" },
    demoMode: Boolean(overrides.demoMode),
  };
}

// From the end of a session until the hub sends a list again. A request that is still on its way
// proves no sign-in.
export function isSignedOut(state) {
  return state.sync.tag === 'AuthRequired' || state.signInPending === true;
}

export function isBulkSelecting(state) {
  if (!state) return false;
  if (state.view?.tag !== "Mail" || state.view?.filter === "trash") return false;
  return state.bulkMode?.tag === "Selecting";
}

function canBulkSelectInState(state) {
  if (!state || state.view?.tag !== "Mail" || state.view?.filter === "trash") return false;
  return visibleThreads(state).length > 0;
}

function enforceBulkInvariant(next) {
  if (!canBulkSelectInState(next)) {
    if (next.bulkMode?.tag === "Off" && (!next.selectedIds || next.selectedIds.length === 0)) {
      return next;
    }
    return { ...next, bulkMode: { tag: "Off" }, selectedIds: [] };
  }
  const list = visibleThreads(next);
  const validIds = new Set(list.map((t) => t.id));
  const selectedIds = (next.selectedIds || []).filter((id) => validIds.has(id));
  const bulkMode =
    selectedIds.length > 0 || next.bulkMode?.tag === "Selecting"
      ? { tag: "Selecting" }
      : { tag: "Off" };
  return { ...next, bulkMode, selectedIds };
}

export function transitionBulkMode(state, action) {
  if (!state || !action || typeof action.type !== "string") return state;
  switch (action.type) {
    case "BULK_MODE_ENTER": {
      if (!canBulkSelectInState(state)) return enforceBulkInvariant(state);
      return state.bulkMode?.tag === "Selecting"
        ? state
        : { ...state, bulkMode: { tag: "Selecting" } };
    }
    case "BULK_MODE_EXIT":
    case "BULK_CLEAR": {
      if (state.bulkMode?.tag === "Off" && (state.selectedIds?.length || 0) === 0) return state;
      return { ...state, bulkMode: { tag: "Off" }, selectedIds: [] };
    }
    case "BULK_TOGGLE": {
      if (!action.id || !canBulkSelectInState(state)) return enforceBulkInvariant(state);
      const list = visibleThreads(state);
      if (!list.some((t) => t.id === action.id)) return state;
      const exists = state.selectedIds.includes(action.id);
      const selectedIds = exists
        ? state.selectedIds.filter((id) => id !== action.id)
        : [...state.selectedIds, action.id];
      return {
        ...state,
        selectedIds,
        bulkMode:
          selectedIds.length > 0 || state.bulkMode?.tag === "Selecting"
            ? { tag: "Selecting" }
            : { tag: "Off" },
      };
    }
    case "BULK_SELECT_ALL": {
      if (!canBulkSelectInState(state)) return enforceBulkInvariant(state);
      const list = visibleThreads(state);
      return {
        ...state,
        selectedIds: list.map((t) => t.id),
        bulkMode: { tag: "Selecting" },
      };
    }
    default:
      return enforceBulkInvariant(state);
  }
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

const firstAgent = (people) => (people ?? []).find((person) => person?.via === "agent")?.handle;

// The agent that a row and a header name: the newest writer, then the publisher of the file.
// `participants` also holds sessions that only read the thread, so it comes last.
export function senderOf(thread) {
  return firstAgent(thread?.contributors) || firstAgent([thread?.artifact_author]) ||
    thread?.owner_handle || thread?.record?.state?.owner || firstAgent(thread?.participants) || null;
}

export function bucketOfThread(thread) {
  if (thread?.trashed_at != null) {
    return "trash";
  }
  const phase = thread?.record?.state?.phase;
  switch (phase) {
    case "inbox":
      return "inbox";
    case "working":
      return "working";
    case "waiting_agent":
      return "waiting_agent";
    case "snoozed":
      return "snoozed";
    case "settled":
      return "settled";
    default:
      return "inbox";
  }
}

export function isHumanViewer(viewer) {
  return viewer?.via === 'human' && (viewer.scope == null || viewer.scope === 'human') &&
    typeof viewer.principal_id === 'string' && viewer.principal_id.trim() !== '';
}

export function viewerChanged(before, after) {
  return before?.principal_id !== after?.principal_id || before?.handle !== after?.handle ||
    before?.via !== after?.via || before?.scope !== after?.scope;
}

export function isReadOnlyArtifact(thread) {
  return thread?.trashed_at == null && typeof thread?.artifact_id === 'string' && thread.artifact_id.trim() !== '' &&
    thread.artifact_kind !== 'form' && !thread.record?.approval?.pending && !isRequest(thread);
}

export function mailFilterOfThread(thread) {
  if (thread?.trashed_at != null) return "trash";
  if (thread?.record?.state?.phase === "snoozed") return "snoozed";
  if (isReadOnlyArtifact(thread)) return "artifacts";
  if (needsHumanAttention(thread)) return "inbox";
  return "all";
}

export function needsHumanAttention(thread) {
  if (!thread || thread.trashed_at != null) return false;
  const phase = thread.record?.state?.phase;
  if (phase === "settled" || phase === "snoozed") return false;
  if (phase === "inbox") return true;
  if (thread.record?.approval?.pending === true) return true;
  return false;
}

export function hasUnreadMail(thread) {
  return thread?.unread_for_human === true || thread?.artifact_unread === true;
}

// A live revision can replace the one in the reader. A preview or a link to a post
// is not a visit to that report. Carry only the revision the human actually opened.
function reportAtOpen(thread) {
  return thread?.artifact_unread === true
    ? { openedReport: { id: thread.artifact_id, rev: thread.artifact_rev } } : {};
}

// Keep the server flags intact during a batch. A refresh can confirm another
// reader's receipt, or bring a newer post that the batch must not cover.
export function pendingArtifactRead(thread, batch) {
  const target = batch?.tag === 'Saving' && batch.targets.get(thread?.id);
  return !!target && mailFilterOfThread(thread) === 'artifacts' &&
    target.artifact_id === thread.artifact_id && target.artifact_rev === thread.artifact_rev &&
    target.artifact_server_rev === thread.artifact_server_rev &&
    target.updated_at === thread.updated_at && target.message_count === thread.message_count;
}

export function mailFilterCounts(threads, trashedThreads = [], artifactReads) {
  const counts = {
    inbox: 0,
    artifacts: 0,
    snoozed: 0,
    all: 0,
    trash: 0,
  };
  for (const thread of threads || []) {
    if (!thread || thread.trashed_at != null) continue;
    counts.all += 1;
    const filter = mailFilterOfThread(thread);
    if (filter === 'inbox' || filter === 'snoozed') counts[filter] += 1;
    if (filter === 'artifacts' && hasUnreadMail(thread) && !pendingArtifactRead(thread, artifactReads)) {
      counts.artifacts += 1;
    }
  }
  for (const trashed of trashedThreads || []) {
    if (trashed) counts.trash += 1;
  }
  return counts;
}

export function bucketCounts(threads, trashedThreads = []) {
  const counts = {
    inbox: 0,
    all: 0,
    working: 0,
    waiting_agent: 0,
    snoozed: 0,
    settled: 0,
    trash: 0,
  };
  for (const thread of threads || []) {
    if (!thread || thread.trashed_at != null) continue;
    counts.all += 1;
    const b = bucketOfThread(thread);
    if (b === "inbox") {
      counts.inbox += 1;
    } else {
      if (b in counts) counts[b] += 1;
      if (needsHumanAttention(thread)) {
        counts.inbox += 1;
      }
    }
  }
  for (const trashed of trashedThreads || []) {
    if (trashed) counts.trash += 1;
  }
  return counts;
}

export function activeMailFilter(state) {
  return state.view.tag === "Mail" ? state.view.filter : state.lastMailFilter;
}

export function isRequest(thread) {
  if (!needsHumanAttention(thread)) return false;
  if (thread.record.approval?.pending) return true;
  const delivery = thread.delivery;
  if (delivery?.artifact_id && thread.artifact_id && delivery.artifact_id !== thread.artifact_id) return false;
  return delivery?.stage === "waiting_human";
}

export function nextRequest(state, currentId) {
  return visibleThreads(state).find(t => t.id !== currentId && isRequest(t)) ?? null;
}

/**
 * A topic that the reader sends away leaves the lists with the press, and not with the answer of the hub.
 *   Shown --THREADS_LEAVING--> Leaving { effect: 'snooze' | 'trash' }
 *   Leaving --the accepted change of the topic, THREAD_STAYED (the hub refused) or the end of the session--> Shown
 * The entry names one press: a late refusal does not end a newer one.
 */
function transitionLeaving(state, action) {
  const leaving = state.leaving ?? NONE_LEAVING;
  const without = (id) => {
    if (!leaving[id]) return leaving;
    const { [id]: _, ...rest } = leaving;
    return rest;
  };
  switch (action.type) {
    case 'THREADS_LEAVING':
      return { ...leaving, ...Object.fromEntries(action.ids.map(id => [id, Object.freeze({ effect: action.effect })])) };
    case 'THREAD_STAYED':
      return action.entry && leaving[action.id] === action.entry ? without(action.id) : leaving;
    case 'THREAD_TRASHED':
    case 'THREAD_PURGED':
    case 'THREAD_PHASE_CHANGED':
      return without(action.id);
    case 'SYNC_AUTH_REQUIRED':
      return NONE_LEAVING;
    default:
      return leaving;
  }
}

/** The topics as the lists show them: a topic that leaves already has the result of its command. */
export function listedThreads(state) {
  const threads = state.threads || [];
  const leaving = state.leaving ?? NONE_LEAVING;
  if (Object.keys(leaving).length === 0) return threads;
  return threads.flatMap(thread => {
    const effect = leaving[thread?.id]?.effect;
    if (!effect) return [thread];
    return effect === 'trash' ? [] : [{ ...thread, record: { ...thread.record, state: { phase: 'snoozed' } } }];
  });
}

// One render asks for the same list many times, and each state object stays as it is.
const visibleLists = new WeakMap();
export function visibleThreads(state) {
  let list = visibleLists.get(state);
  if (!list) visibleLists.set(state, list = sortedThreads(state));
  return list;
}

function sortedThreads(state) {
  const filter = activeMailFilter(state);
  if (filter === "trash") {
    return [...(state.trashedThreads || [])].sort(
      (a, b) => (b.trashed_at || b.updated_at || 0) - (a.trashed_at || a.updated_at || 0),
    );
  }
  const filtered = listedThreads(state).filter(t =>
    t && t.trashed_at == null && (filter === 'all' || mailFilterOfThread(t) === filter));
  return filtered.sort((a, b) => {
    if (filter === "inbox") {
      const priority = Number(isRequest(b)) - Number(isRequest(a));
      if (priority) return priority;
    }
    return (b.updated_at || 0) - (a.updated_at || 0) || a.id.localeCompare(b.id);
  });
}

export function activeThreadOf(state) {
  if (state.linkHold.tag === 'Held') return null;
  if (state.linkHold.tag === 'Target' || state.linkHold.tag === 'Bound') {
    if (state.view.tag !== 'Mail' && state.view.tag !== 'Thread') return null;
    const id = state.linkHold.threadId;
    return state.threads.find(t => t.id === id) ?? state.trashedThreads.find(t => t.id === id) ?? null;
  }
  if (state.view.tag === "Thread") {
    return (
      state.threads.find((t) => t.id === state.view.id) ||
      state.trashedThreads.find((t) => t.id === state.view.id) ||
      null
    );
  }
  if (state.view.tag === "Mail") {
    const heldId = heldThreadId(state);
    if (heldId && !state.leaving?.[heldId]) {
      const held = state.threads.find((t) => t.id === heldId && t.trashed_at == null);
      if (held) return held;
    }
    const list = visibleThreads(state);
    if (list.length === 0) return null;
    if (state.activeThreadId) {
      const found = list.find((t) => t.id === state.activeThreadId);
      if (found) return found;
    }
    return list[clampIndex(state.selectedIndex, list.length)] || list[0] || null;
  }
  return null;
}

/** True when the open topic is pinned by an active after-send hold or a bound/target link. */
export function hasPinnedThread(state, active = activeThreadOf(state)) {
  if (!active) return false;
  const heldId = heldThreadId(state);
  if (heldId && !state.leaving?.[heldId]) return true;
  return (state.linkHold.tag === 'Bound' || state.linkHold.tag === 'Target') && state.linkHold.threadId === active.id;
}

function clampIndex(index, length) {
  if (length <= 0) return 0;
  return Math.max(0, Math.min(index, length - 1));
}

function updateThreadById(threads, id, updater) {
  return threads.map((t) => (t.id === id ? updater(t) : t));
}

// Another device can answer the request that the reader chose, or an agent can take the thread. It then
// leaves this list, but it stays in the reader until the reader moves.
function holdChosenReader(state, threads, afterSend) {
  if (afterSend.tag === 'Holding' || state.linkHold.tag !== 'None' || state.view.tag !== 'Mail' || state.viewport !== 'split') return afterSend;
  const shown = activeThreadOf(state);
  if (!shown || shown.id !== state.chosen) return afterSend;
  const now = threads.find((t) => t.id === shown.id);
  const left = now && now.trashed_at == null && mailFilterOfThread(now) === 'all' && activeMailFilter(state) !== 'all';
  return left ? transitionAfterSend(afterSend, { type: 'AFTER_SEND_HOLD', threadId: shown.id }) : afterSend;
}

function syncQueueSelection(next, preferActiveId = true) {
  const list = visibleThreads(next);
  const heldId = heldThreadId(next);
  if (heldId && !next.leaving?.[heldId]) {
    const heldExists = next.threads.some((t) => t.id === heldId && t.trashed_at == null);
    if (heldExists) {
      const heldIdx = list.findIndex((t) => t.id === heldId);
      return enforceBulkInvariant({
        ...next,
        // A thread that was the last row keeps its place after the end, so "k" opens the row above it.
        selectedIndex: heldIdx >= 0 ? heldIdx : clampIndex(next.selectedIndex, list.length + 1),
        activeThreadId: heldId,
      });
    }
  }

  if (list.length === 0) {
    return enforceBulkInvariant({
      ...next,
      selectedIndex: 0,
      activeThreadId: null,
    });
  }

  if (preferActiveId && next.activeThreadId) {
    const idx = list.findIndex((t) => t.id === next.activeThreadId);
    if (idx >= 0) {
      return enforceBulkInvariant({
        ...next,
        selectedIndex: idx,
        activeThreadId: list[idx].id,
      });
    }
  }

  const clamped = clampIndex(next.selectedIndex, list.length);
  return enforceBulkInvariant({
    ...next,
    selectedIndex: clamped,
    activeThreadId: list[clamped].id,
  });
}

function cachedArtifact(incoming, previous) {
  if (incoming.artifact) return incoming.artifact;
  const cached = previous.artifact;
  if (!cached) return null;
  if (!incoming.artifact_id || incoming.artifact_id !== cached.id) return null;
  if (incoming.artifact_rev != null && incoming.artifact_rev !== cached.artifact_rev) return null;
  if (incoming.artifact_server_rev != null && incoming.artifact_server_rev !== cached.server_rev) return null;
  return cached;
}

// Only accepted actions reach this transition. A new Held object also retires
// the previous visit, even on Back to the same address. Target permits the
// named thread while a post loads, never a fallback or a read receipt. Bound
// keeps an opened link on its thread until the reader chooses: if the thread
// leaves the list (another client trashed it), the hold returns, never a fallback.
function transitionLinkHold(state, action, next) {
  const hold = state.linkHold;
  switch (action.type) {
    case 'LINK_STARTED':
    case 'LINK_FAILED':
      return { tag: 'Held' };
    case 'LINK_OPENED':
      // Each opened link gets its own visit token, so a late command result from an
      // earlier visit to the same thread cannot release this one.
      return hold.tag === 'Target' ? { tag: 'Bound', threadId: hold.threadId, visit: {} } : { tag: 'None' };
    case 'MOVE_SELECTION':
      return { tag: 'None' };
    case 'READER_ACTING':
      // A count: each command's own result decides only for itself.
      return { ...hold, acting: (Number(hold.acting) || 0) + 1 };
    case 'CHOICE_LOST':
      return hold.tag === 'Bound' && hold.threadId === action.id ? { tag: 'None' } : hold;
    case 'SYNC_AUTH_REQUIRED':
      // A new sign-in retires an opened link and its visit token.
      return hold.tag === 'Bound' ? { tag: 'None' } : hold;
    case 'VIEWER_LOADED':
      return hold.tag === 'Bound' && viewerSwitched(state, action) ? { tag: 'None' } : hold;
    case 'READER_ACTED': {
      if (action.ok) return { tag: 'None' };
      // Another command on the bound thread still runs: its result decides.
      if (hold.tag === 'Bound' && hold.threadId === action.id && hold.acting > 1) return { ...hold, acting: hold.acting - 1 };
      // A rejected command keeps the binding only while its thread is still on screen.
      // A post visit whose thread left the list opens again (app.js keepNewerPostVisit).
      const known = next.threads.some(t => t.id === hold.threadId) || next.trashedThreads.some(t => t.id === hold.threadId);
      const shown = next.view.tag === 'Thread'
        ? next.view.id === hold.threadId && known
        : visibleThreads(next).some(t => t.id === hold.threadId);
      return shown ? { tag: 'Bound', threadId: hold.threadId, visit: hold.visit } : { tag: 'Held' };
    }
    case 'OPEN_THREAD':
    case 'SELECT_THREAD':
      if (!action.linkVisit && !action.postVisit) return { tag: 'None' };
      // A live refresh can reselect a post that was already verified.
      if (hold.tag === 'None' || (hold.tag === 'Bound' && hold.threadId === action.id)) return hold;
      return { tag: 'Target', threadId: action.id };
    case 'SELECT_AGENT_CONVERSATION':
      return action.key ? { tag: 'None' } : hold;
    case 'NAVIGATE_MAIL':
      if (!action.fromHistory) return { tag: 'None' };
      return hold.tag === 'None' ? hold : { tag: 'Held' };
    case 'CLOSE_OR_BACK':
    case 'OPEN_AGENTS':
    case 'OPEN_PEERS':
    case 'OPEN_SEARCH':
    case 'OPEN_SETTINGS':
    case 'OPEN_LIBRARY':
    case 'NAVIGATE_BUCKET':
      if (next.view === state.view) return hold;
      // A pending link that loses its view chooses nothing. Back from an opened link
      // returns to the list without a row choice. Going to another place (Agents,
      // Settings, Search) is a deliberate move, after which normal use applies.
      if (hold.tag === 'Target') return { tag: 'Held' };
      if (hold.tag === 'Bound') return action.type === 'CLOSE_OR_BACK' ? { tag: 'Held' } : { tag: 'None' };
      return hold;
    default:
      // A refresh can move the target out of this filter before its post loads.
      // Require a fresh selection of the target before a reveal can release it.
      // While a command on the bound thread runs, its result decides (READER_ACTED).
      // A thread that only left this filter (another device answered it) stays on screen.
      if (hold.tag === 'Bound' && !hold.acting && next.activeThreadId !== hold.threadId &&
          !next.threads.some(t => t.id === hold.threadId && t.trashed_at == null)) return { tag: 'Held' };
      if (hold.tag === 'Target' && (next.activeThreadId !== hold.threadId ||
          (action.type === 'THREAD_PHASE_CHANGED' && action.id === hold.threadId && action.state?.phase === 'snoozed'))) {
        return { tag: 'Held' };
      }
      return hold;
  }
}

export function pairKeyOf(a, b) {
  return [String(a || ""), String(b || "")].sort().join("::");
}

// Keep the same peer-pair keys in the Agents rail and the reducer.
export function peerConversationKey(item) {
  if (!item?.from_handle || !item.to_handle || item.thread_id ||
      (item.kind === 'send' && !String(item.body || '').trim()) ||
      item.from_via === 'human' || item.to_via === 'human' ||
      (item.reply && (item.reply.from_via === 'human' || item.reply.from_handle !== item.to_handle)) ||
      !['ask', 'ask_failed', 'send', 'reply', 'handoff'].includes(item.kind)) return null;
  return pairKeyOf(item.from_handle, item.to_handle);
}

function validConversation(state, key) {
  if (state.view.tag !== 'Agents' || state.agentsMode !== 'conversations' || typeof key !== 'string') return false;
  if (key.startsWith('thread:')) return state.threads.some(t => t.trashed_at == null && `thread:${t.id}` === key);
  if (!key.startsWith('pair:')) return false;
  return state.activity.some(item => peerConversationKey(item) === key.slice(5));
}

// A page load can lose or break a link in more ways than the link code can see. So
// reads and single-thread keys reach only the one thread that the reader chose since
// the page load, the last link start or failure and the last sign-in: a row, j or k,
// Enter, a conversation, a tap, click or typing in the thread on screen, a link that
// opens, or the next row after the reader's own accepted command on the chosen
// thread. An opened link (Bound) may act on its own thread. A remote change that
// moves the selection to another row does not move the choice.
export function chosenThreadId(state) {
  if (state.sync.tag === 'AuthRequired') return null;
  return state.linkHold.tag === 'Bound' ? state.linkHold.threadId : state.chosen ?? null;
}

export function mayActOn(state, id) {
  return typeof id === 'string' && id !== '' && id === chosenThreadId(state);
}

// A change of the signed-in person (not the first viewer load) is a new sign-in.
function viewerSwitched(state, action) {
  return action.type === 'VIEWER_LOADED' && state.viewer != null && viewerChanged(state.viewer, action.viewer || null);
}

function transitionChosen(state, action, next) {
  if (next.sync.tag === 'AuthRequired' || viewerSwitched(state, action)) return null;
  const shown = () => activeThreadOf(next)?.id ?? null;
  switch (action.type) {
    case 'LINK_STARTED':
    case 'LINK_FAILED':
    case 'SYNC_AUTH_REQUIRED':
    case 'CHOICE_LOST':
      return null;
    case 'OPEN_THREAD':
    case 'SELECT_THREAD':
      return action.linkVisit || action.postVisit ? state.chosen ?? null : action.id;
    case 'MOVE_SELECTION':
      return shown();
    case 'READER_ADVANCED':
      return action.to;
    case 'LINK_OPENED':
      return next.linkHold.tag === 'Bound' ? next.linkHold.threadId : null;
    case 'READER_CHOSE':
      return action.id;
    case 'READER_ACTED':
      // Reached only for the current visit of a bound link.
      return action.ok ? action.id : state.chosen ?? null;
    case 'SELECT_AGENT_CONVERSATION':
      if (!action.key) return state.chosen ?? null;
      return String(action.key).startsWith('thread:') ? String(action.key).slice('thread:'.length) : null;
    default:
      return state.chosen ?? null;
  }
}

const CHOICE_RESETS = new Set(['LINK_STARTED', 'LINK_FAILED', 'SYNC_AUTH_REQUIRED', 'CHOICE_LOST']);

export function reduce(state, action) {
  if (!action || typeof action.type !== 'string') return state;
  const leaving = transitionLeaving(state, action);
  const next = reduceWorkspace(leaving === (state.leaving ?? NONE_LEAVING) ? state : { ...state, leaving }, action);
  if (next === state) return state;
  const held = applyLinkHold(state, action, next);
  const chosen = transitionChosen(state, action, held);
  const withChoice = held.chosen === chosen ? held : { ...held, chosen };
  const serial = state.chosenSerial ?? 0;
  const changed = CHOICE_RESETS.has(action.type) || viewerSwitched(state, action) ||
    chosenThreadId(state) !== chosenThreadId(withChoice);
  return changed ? { ...withChoice, chosenSerial: serial + 1 } : withChoice;
}

// Taken when the reader's command on the chosen thread starts: the row that the queue
// shows after the command's own update, and the choice serial. The result may choose
// that row only while the same choice holds and that row is still the one on screen.
export function advanceToken(state, from, update) {
  if (!update || !mayActOn(state, from)) return null;
  // An accepted command releases an opened link before its update (READER_ACTED).
  const base = state.linkHold.tag === 'Bound' ? { ...state, linkHold: { tag: 'None' } } : state;
  const updates = Array.isArray(update) ? update : [update];
  const to = activeThreadOf(updates.reduce((s, u) => reduce(s, u), base))?.id ?? null;
  return to && to !== from ? { from, to, serial: state.chosenSerial ?? 0 } : null;
}

function applyLinkHold(state, action, next) {
  const linkHold = transitionLinkHold(state, action, next);
  // Apply the constraint after queue synchronization, including live updates,
  // viewport changes and late completions of an earlier form submission.
  if (linkHold.tag === 'Held') {
    return { ...next, linkHold, activeThreadId: null, selectedIndex: -1, agentsSelectedConversation: null };
  }
  // While an opened link holds its thread, no fallback row may take its place.
  if (linkHold.tag === 'Bound' && next.activeThreadId !== linkHold.threadId) {
    // Keep the queue position, so an accepted command advances to the next row.
    const index = visibleThreads(next).findIndex(t => t.id === linkHold.threadId);
    return { ...next, linkHold, activeThreadId: linkHold.threadId, selectedIndex: index >= 0 ? index : state.selectedIndex };
  }
  return linkHold === state.linkHold ? next : { ...next, linkHold };
}

function reduceWorkspace(state, action) {
  switch (action.type) {
    case 'LINK_STARTED':
    case 'LINK_FAILED': {
      // Retain the narrow Back button until the visit finishes. A failed visit
      // returns to the list even when a palette or drawer covered the reader.
      const list = state.view.tag === 'Mail' || state.view.tag === 'Artifact' ||
        (action.type === 'LINK_FAILED' && state.view.tag === 'Thread');
      return {
        ...state, view: list ? { tag: 'Mail', filter: state.lastMailFilter } : state.view,
        palette: { tag: 'Closed' }, drawerOpen: false,
        afterSend: transitionAfterSend(state.afterSend, { type: 'AFTER_SEND_CLEAR' }),
      };
    }
    case 'READER_ACTING':
      return state.linkHold.tag === 'Bound' && state.linkHold.threadId === action.id ? { ...state } : state;
    case 'THREADS_LEAVING': {
      const next = syncQueueSelection({ ...state }, true);
      return action.endsSelection ? { ...next, bulkMode: { tag: 'Off' }, selectedIds: [] } : next;
    }
    case 'THREAD_STAYED': {
      // The reader chose nothing else since the press, so the topic that comes back is the open one again.
      const again = state.linkHold.tag === 'None' && chosenThreadId(state) === action.id;
      return syncQueueSelection(again ? { ...state, activeThreadId: action.id } : { ...state }, true);
    }
    case 'CHOICE_LOST':
      // A link whose loss became known only after the reader left it: the choice that
      // it made ends, if that choice still holds. The view stays.
      return action.serial === (state.chosenSerial ?? 0) && chosenThreadId(state) === action.id ? { ...state } : state;
    case 'READER_ADVANCED': {
      // The reader's own command on the chosen thread succeeded: the row that it named
      // at its start follows, if the choice did not change and that row is on screen.
      const current = typeof action.from === 'string' && typeof action.to === 'string' &&
        action.serial === (state.chosenSerial ?? 0) && chosenThreadId(state) === action.from &&
        activeThreadOf(state)?.id === action.to;
      return current ? { ...state } : state;
    }
    case 'READER_CHOSE': {
      // A tap, click or typing in the thread on screen chooses it; never one behind a hold.
      if (state.sync.tag === 'AuthRequired' || chosenThreadId(state) === action.id ||
        (state.linkHold.tag !== 'None' && state.linkHold.tag !== 'Bound')) return state;
      const shown = activeThreadOf(state)?.id === action.id ||
        (state.view.tag === 'Agents' && state.agentsSelectedConversation === 'thread:' + action.id);
      return shown ? { ...state } : state;
    }
    case 'READER_ACTED':
      // A command that the hub accepted on the bound thread is a reader choice; the
      // queue then advances as usual. A rejected one returns to the binding or a hold.
      if (state.linkHold.tag !== 'Bound' || state.linkHold.threadId !== action.id ||
          action.visit !== state.linkHold.visit) return state;
      return action.ok ? syncQueueSelection({ ...state }, true) : { ...state };
    case 'LINK_OPENED':
      if (state.linkHold.tag === 'Target' && activeThreadOf(state)) return { ...state };
      if (state.linkHold.tag === 'Held' && state.view.tag === 'Artifact' && state.view.phase === 'Ready') return { ...state };
      return state;

    case "VIEWER_LOADED": {
      const viewer = action.viewer || null;
      const changed = viewerChanged(state.viewer, viewer);
      if (
        !changed && state.viewer && viewer &&
        state.viewer.name === viewer.name && state.viewer.label === viewer.label
      ) return state;
      return { ...state, viewer, artifactReads: changed ? { tag: 'Idle' } : state.artifactReads };
    }

    case 'ARTIFACTS_READ_START': {
      if (state.linkHold.tag === 'Held' || state.linkHold.tag === 'Target' || !isHumanViewer(state.viewer) || state.artifactReads.tag !== 'Idle' || state.sync.tag === 'AuthRequired' ||
          state.view.tag !== 'Mail' || state.view.filter !== 'artifacts' || isBulkSelecting(state)) return state;
      const targets = new Map(visibleThreads(state).filter(hasUnreadMail).map(t => [t.id, t]));
      return targets.size ? { ...state, artifactReads: { tag: 'Saving', targets } } : state;
    }

    case 'ARTIFACTS_READ_DONE': {
      if (state.artifactReads.tag !== 'Saving' || state.artifactReads !== action.batch) return state;
      const threads = state.threads.map(t => {
        if (!action.saved.has(t.id) || !pendingArtifactRead(t, action.batch)) return t;
        const target = action.batch.targets.get(t.id);
        return { ...t, ...(target.unread_for_human && { unread_for_human: false }),
          ...(target.artifact_unread && { artifact_unread: false }) };
      });
      return { ...state, threads, artifactReads: { tag: 'Idle' } };
    }

    case "PASSWORD_STATUS_UPDATED": {
      if (!["stored", "env", "none"].includes(action.passwordSource)) return state;
      const passwordConfigured = action.passwordSource !== "none";
      const passwordlessLan = action.passwordSource === "none" && action.passwordlessLan === true;
      const canRemovePassword = action.passwordSource === "stored" && action.canRemovePassword === true;
      if (
        state.passwordSource === action.passwordSource &&
        state.passwordConfigured === passwordConfigured &&
        state.passwordlessLan === passwordlessLan &&
        state.canRemovePassword === canRemovePassword
      ) return state;
      return {
        ...state,
        passwordSource: action.passwordSource,
        passwordConfigured,
        passwordlessLan,
        canRemovePassword,
      };
    }

    case "PEERS_LOADED":
      return { ...state, peers: Array.isArray(action.peers) ? [...action.peers] : [], peersLoaded: true };

    case "ACTIVITY_LOADED":
      return { ...state, activity: Array.isArray(action.activity) ? [...action.activity] : [] };

    case "THREADS_LOADED": {
      const prevById = new Map(state.threads.map((t) => [t.id, t]));
      const threads = Array.isArray(action.threads)
        ? action.threads.map((incoming) => {
            const prev = prevById.get(incoming.id);
            if (!prev) return incoming;
            return {
              ...incoming,
              // List rows are complete. Only the separately fetched detail can survive a refresh.
              artifact: cachedArtifact(incoming, prev),
              messages: incoming.messages ?? prev.messages,
              events: incoming.events ?? prev.events,
              reads: incoming.reads ?? prev.reads,
              participants: incoming.participants ?? prev.participants,
            };
          })
        : [];

      const heldId = heldThreadId(state);
      const afterSend =
        heldId && !threads.some((t) => t.id === heldId && t.trashed_at == null)
          ? transitionAfterSend(state.afterSend, { type: "AFTER_SEND_CLEAR" })
          : holdChosenReader(state, threads, state.afterSend);
      const next = {
        ...state,
        threads,
        afterSend,
        signInPending: false,
        sync: state.sync.tag === "AuthRequired" ? { tag: "Idle" } : state.sync,
      };
      return syncQueueSelection(next, true);
    }

    case "TRASH_LOADED": {
      const trashedThreads = Array.isArray(action.threads) ? [...action.threads] : [];
      if (state.trashedThreads.length === 0 && trashedThreads.length === 0) return state;
      const next = { ...state, trashedThreads };
      return syncQueueSelection(next, true);
    }

    case "THREAD_UPSERT": {
      if (!action.thread?.id) return state;
      const isTrashed = action.thread.trashed_at != null;
      if (isTrashed) {
        const exists = state.trashedThreads.some((t) => t.id === action.thread.id);
        const trashedThreads = exists
          ? updateThreadById(state.trashedThreads, action.thread.id, () => action.thread)
          : [action.thread, ...state.trashedThreads];
        const threads = state.threads.filter((t) => t.id !== action.thread.id);
        const afterSend =
          heldThreadId(state) === action.thread.id
            ? transitionAfterSend(state.afterSend, { type: "AFTER_SEND_CLEAR" })
            : state.afterSend;
        return syncQueueSelection({ ...state, threads, trashedThreads, afterSend }, true);
      }
      const exists = state.threads.some((t) => t.id === action.thread.id);
      const threads = exists
        ? updateThreadById(state.threads, action.thread.id, () => action.thread)
        : [action.thread, ...state.threads];
      return syncQueueSelection({ ...state, threads }, true);
    }

    case "THREAD_PHASE_CHANGED": {
      const threads = updateThreadById(state.threads, action.id, (t) => ({
        ...t,
        updated_at: action.updatedAt ?? Math.floor(Date.now() / 1000),
        delivery: action.delivery !== undefined ? action.delivery : t.delivery,
        record: {
          ...t.record,
          state: action.state,
          approval: action.approval ?? t.record?.approval ?? { pending: false, approved_by: null },
        },
      }));
      const afterSend =
        heldThreadId(state) === action.id && action.state?.phase === "snoozed"
          ? transitionAfterSend(state.afterSend, { type: "AFTER_SEND_CLEAR" })
          : state.afterSend;
      // A late command result is not a sign-in: the sign-in screen stays.
      const next = { ...state, threads, afterSend };
      return syncQueueSelection(next, true);
    }

    case "THREAD_TRASHED": {
      const target = state.threads.find((t) => t.id === action.id);
      const threads = state.threads.filter((t) => t.id !== action.id);
      const now = Math.floor(Date.now() / 1000);
      const trashedItem = target
        ? {
            ...target,
            trashed_at: action.trashed_at ?? now,
            purge_at: action.purge_at ?? now + 2592000,
            trashed_by: action.trashed_by ?? "owner",
          }
        : null;
      const trashedThreads = trashedItem
        ? [trashedItem, ...state.trashedThreads.filter((t) => t.id !== action.id)]
        : state.trashedThreads;
      const nextView =
        state.view.tag === "Thread" && state.view.id === action.id
          ? { tag: "Mail", filter: state.lastMailFilter }
          : state.view;
      const afterSend =
        heldThreadId(state) === action.id
          ? transitionAfterSend(state.afterSend, { type: "AFTER_SEND_CLEAR" })
          : state.afterSend;
      return syncQueueSelection(
        {
          ...state,
          view: nextView,
          afterSend,
          threads,
          trashedThreads,
          selectedIds: state.selectedIds.filter((id) => id !== action.id),
        },
        true,
      );
    }

    case "THREAD_RESTORED": {
      const target = state.trashedThreads.find((t) => t.id === action.id);
      const trashedThreads = state.trashedThreads.filter((t) => t.id !== action.id);
      let threads = state.threads;
      if (target) {
        const restored = { ...target };
        delete restored.trashed_at;
        delete restored.purge_at;
        delete restored.trashed_by;
        threads = [restored, ...state.threads.filter((t) => t.id !== action.id)];
      }
      return syncQueueSelection({ ...state, threads, trashedThreads }, true);
    }

    case "THREAD_PURGED": {
      const trashedThreads = state.trashedThreads.filter((t) => t.id !== action.id);
      const threads = state.threads.filter((t) => t.id !== action.id);
      const nextView =
        state.view.tag === "Thread" && state.view.id === action.id
          ? { tag: "Mail", filter: state.lastMailFilter }
          : state.view;
      const afterSend =
        heldThreadId(state) === action.id
          ? transitionAfterSend(state.afterSend, { type: "AFTER_SEND_CLEAR" })
          : state.afterSend;
      return syncQueueSelection(
        {
          ...state,
          view: nextView,
          afterSend,
          threads,
          trashedThreads,
          selectedIds: state.selectedIds.filter((id) => id !== action.id),
        },
        true,
      );
    }

    case "VIEWPORT_CHANGED": {
      if (!Number.isFinite(action.width) || action.width <= 0) return state;
      const viewport = viewportForWidth(action.width);
      if (viewport === state.viewport) return state;
      const next = { ...state, viewport, drawerOpen: false };
      if (viewport === "split" && state.view.tag === "Thread") {
        // In split mode the list is live, not a backdrop to a Thread view.
        const active = activeThreadOf(state);
        const id = state.view.id;
        const filter = active && !heldThreadId(state) && !visibleThreads(state).some(t => t.id === id)
          ? mailFilterOfThread(active) : state.lastMailFilter;
        return syncQueueSelection({
          ...next, view: { tag: "Mail", filter, readingId: id, openedReport: state.view.openedReport },
          lastMailFilter: filter, activeThreadId: id,
        });
      }
      if (state.viewport === "split" && state.view.tag === "Mail" && !isBulkSelecting(state)) {
        // A passive preview collapses to the list. Keep an explicit reader or editor open.
        const active = activeThreadOf(state);
        if (active && (action.reading || state.view.readingId === active.id || heldThreadId(state) === active.id)) {
          return { ...next, view: { tag: "Thread", id: active.id, openedReport: state.view.openedReport } };
        }
      }
      return next;
    }

    case "NAVIGATE_MAIL": {
      const nextFilter = normalizeMailFilter(action.filter);
      if (!nextFilter) return state;
      // Back from a thread to its list on a phone: the row of that thread stays the current row.
      if (action.fromHistory && state.viewport !== 'split' && state.view.tag !== 'Mail' && nextFilter === state.lastMailFilter) {
        return syncQueueSelection({
          ...state,
          view: { tag: "Mail", filter: nextFilter },
          afterSend: transitionAfterSend(state.afterSend, { type: "AFTER_SEND_CLEAR" }),
          drawerOpen: false,
          palette: { tag: "Closed" },
        }, true);
      }
      const next = {
        ...state,
        view: { tag: "Mail", filter: nextFilter },
        lastMailFilter: nextFilter,
        afterSend: transitionAfterSend(state.afterSend, { type: "AFTER_SEND_CLEAR" }),
        drawerOpen: false,
        palette: { tag: "Closed" },
        selectedIndex: 0,
        activeThreadId: null,
        selectedIds: [],
        bulkMode: { tag: "Off" },
      };
      return syncQueueSelection(next, false);
    }

    case "NAVIGATE_BUCKET": {
      if (action.bucket === "working" || action.bucket === "waiting_agent") {
        return {
          ...state,
          view: { tag: "Agents" },
          afterSend: transitionAfterSend(state.afterSend, { type: "AFTER_SEND_CLEAR" }),
          drawerOpen: false,
          palette: { tag: "Closed" },
          selectedIds: [],
          bulkMode: { tag: "Off" },
        };
      }
      const nextFilter = normalizeMailFilter(action.bucket);
      if (!nextFilter) return state;
      const next = {
        ...state,
        view: { tag: "Mail", filter: nextFilter },
        lastMailFilter: nextFilter,
        afterSend: transitionAfterSend(state.afterSend, { type: "AFTER_SEND_CLEAR" }),
        drawerOpen: false,
        palette: { tag: "Closed" },
        selectedIndex: 0,
        activeThreadId: null,
        selectedIds: [],
        bulkMode: { tag: "Off" },
      };
      return syncQueueSelection(next, false);
    }

    case "OPEN_AGENTS":
    case "OPEN_PEERS": {
      return {
        ...state,
        view: { tag: "Agents" },
        afterSend: transitionAfterSend(state.afterSend, { type: "AFTER_SEND_CLEAR" }),
        drawerOpen: false,
        palette: { tag: "Closed" },
        selectedIds: [],
        bulkMode: { tag: "Off" },
      };
    }

    case 'FILTER_TOPICS':
      if (!Object.hasOwn(TOPIC_FILTERS, action.filter)) return state;
      return {...state,topicFilter:action.filter,agentsSelectedConversation:null};

    case "SET_AGENTS_MODE": {
      if (!AGENTS_MODE_SET.has(action.mode)) return state;
      return { ...state, agentsMode: action.mode };
    }

    case "TOGGLE_AGENT_FILTER": {
      const handle = action.handle ? String(action.handle) : null;
      const nextHandle = !handle || state.agentsFilterHandle === handle ? null : handle;
      return {
        ...state,
        agentsFilterHandle: nextHandle,
        agentsSelectedConversation: null,
      };
    }

    case "SELECT_AGENT_CONVERSATION": {
      if (state.linkHold.tag !== 'None' && !validConversation(state, action.key)) return state;
      return {
        ...state,
        agentsSelectedConversation: action.key ? String(action.key) : null,
      };
    }


    case "SELECT_THREAD": {
      if (state.view.tag !== 'Mail' || !action.id) return state;
      const list = visibleThreads(state);
      const idx = list.findIndex((t) => t.id === action.id);
      if (idx < 0) return state;
      const afterSend =
        heldThreadId(state) !== action.id
          ? transitionAfterSend(state.afterSend, { type: "AFTER_SEND_CLEAR" })
          : state.afterSend;
      return {
        ...state,
        afterSend,
        selectedIndex: idx,
        activeThreadId: action.id,
        view: state.viewport === 'split'
          ? { tag: 'Mail', filter: state.view.filter, readingId: action.id, ...reportAtOpen(list[idx]) } : state.view,
        drawerOpen: false,
      };
    }

    case "OPEN_THREAD": {
      if (!action.id) return state;
      const found =
        state.threads.find((t) => t.id === action.id) ||
        state.trashedThreads.find((t) => t.id === action.id) ||
        null;
      // A stale search hit must not open the fallback row in the split reader.
      if (!found) return state;
      const keepFilter = heldThreadId(state) === action.id || (state.lastMailFilter === "all" && found.trashed_at == null);
      // Back and Forward name the list that the reader came from.
      const named = normalizeMailFilter(action.filter);
      const inNamed = named && visibleThreads({ ...state, lastMailFilter: named, view: { tag: 'Mail', filter: named } }).some((t) => t.id === found.id);
      const nextFilter = inNamed ? named : keepFilter ? state.lastMailFilter : mailFilterOfThread(found);
      const afterSend =
        heldThreadId(state) !== action.id
          ? transitionAfterSend(state.afterSend, { type: "AFTER_SEND_CLEAR" })
          : state.afterSend;
      const report = action.postVisit ? {} : reportAtOpen(found);
      const next = {
        ...state,
        view: state.viewport === "split"
          ? { tag: "Mail", filter: nextFilter, readingId: action.id, ...report }
          : { tag: "Thread", id: action.id, ...report },
        lastMailFilter: nextFilter,
        afterSend,
        activeThreadId: action.id,
        drawerOpen: false,
        palette: { tag: "Closed" },
        selectedIds: [],
        bulkMode: { tag: "Off" },
      };
      const list = visibleThreads(next);
      const idx = list.findIndex((t) => t.id === action.id);
      return {
        ...next,
        selectedIndex: idx >= 0 ? idx : clampIndex(state.selectedIndex, list.length),
      };
    }

    case 'OPEN_SEARCH': {
      const query = typeof action.query === "string" ? action.query : "";
      return {
        ...state,
        view: query ? { tag: "Search", phase: "Idle", query } : state.view.tag === "Search" ? state.view : state.lastSearch,
        afterSend: transitionAfterSend(state.afterSend, { type: "AFTER_SEND_CLEAR" }),
        drawerOpen: false,
        palette: { tag: "Closed" },
        selectedIds: [],
        bulkMode: { tag: "Off" },
      };
    }

    // A search belongs to this visit. Editing or leaving drops the pending request ID.
    case "SEARCH_QUERY_CHANGED":
    case "SEARCH_SUBMITTED": {
      if (state.view.tag !== "Search") return state;
      const query = typeof action.query === "string" ? action.query : "";
      const view = { tag: "Search", phase: "Idle", query };
      if (action.type === "SEARCH_SUBMITTED" && query.trim() && Number.isSafeInteger(action.requestId)) {
        return { ...state, view: { ...view, phase: "Loading", requestId: action.requestId } };
      }
      return { ...state, view, lastSearch: view };
    }

    case "SEARCH_RESULTS_LOADED":
    case "SEARCH_FAILED": {
      const { tag, phase, query, requestId } = state.view;
      if (tag !== "Search" || phase !== "Loading" || requestId !== action.requestId) return state;
      if (action.type === "SEARCH_FAILED") {
        return { ...state, view: { tag, query, phase: "Failed", error: String(action.error || "Search failed.") } };
      }
      const validHit = (hit) => validLinkId(hit?.thread_id) &&
        (hit.message_id == null || validLinkId(hit.message_id)) &&
        typeof hit.title === "string" && (hit.snippet == null || typeof hit.snippet === "string");
      if (!Array.isArray(action.results) || !action.results.every(validHit)) {
        return { ...state, view: { tag, query, phase: "Failed", error: "Invalid search results." } };
      }
      const results = [...action.results];
      const view = { tag, query, phase: "Ready", results };
      return { ...state, view, lastSearch: view };
    }

    case "OPEN_LIBRARY":
    case "OPEN_SETTINGS": {
      const type = LIBRARY_TYPES.includes(action.only) ? action.only : null;
      if (action.type === "OPEN_LIBRARY" && state.view.tag === "Library" && state.view.type === type) return state;
      return {
        ...state,
        view: action.type === "OPEN_LIBRARY" ? { tag: "Library", type } : { tag: "Settings" },
        afterSend: transitionAfterSend(state.afterSend, { type: "AFTER_SEND_CLEAR" }),
        drawerOpen: false,
        palette: { tag: "Closed" },
        selectedIds: [],
        bulkMode: { tag: "Off" },
      };
    }

    case "OPEN_ARTIFACT": {
      const id = typeof action.id === "string" ? action.id.trim() : "";
      if (!id) return state;
      const hasArtifact = Boolean(action.artifact && typeof action.artifact === "object");
      const view = hasArtifact
        ? { tag: "Artifact", id, phase: "Ready", artifact: action.artifact }
        : {
            tag: "Artifact",
            id,
            phase: "Loading",
            requestId: Number.isSafeInteger(action.requestId) ? action.requestId : 0,
          };
      return {
        ...state,
        view,
        afterSend: transitionAfterSend(state.afterSend, { type: "AFTER_SEND_CLEAR" }),
        drawerOpen: false,
        palette: { tag: "Closed" },
        selectedIds: [],
        bulkMode: { tag: "Off" },
      };
    }

    case "ARTIFACT_LOADED": {
      if (state.view.tag !== "Artifact" || state.view.id !== action.id) return state;
      if (!action.artifact || typeof action.artifact !== "object") return state;
      if (state.view.phase === "Loading") {
        if (action.requestId !== state.view.requestId) return state;
      } else if (state.view.phase !== "Ready" || action.requestId != null) {
        return state;
      }
      return {
        ...state,
        view: { tag: "Artifact", id: action.id, phase: "Ready", artifact: action.artifact },
      };
    }

    case "ARTIFACT_FAILED": {
      if (
        state.view.tag !== "Artifact" ||
        state.view.phase !== "Loading" ||
        state.view.id !== action.id ||
        state.view.requestId !== action.requestId
      ) {
        return state;
      }
      return {
        ...state,
        view: {
          tag: "Artifact",
          id: action.id,
          phase: "Error",
          error: String(action.error || "Unable to load artifact."),
          status: typeof action.status === "number" ? action.status : null,
        },
      };
    }

    case "CLOSE_OR_BACK": {
      if (state.palette.tag === "Open") {
        return { ...state, palette: { tag: "Closed" } };
      }
      if (state.drawerOpen) {
        return { ...state, drawerOpen: false };
      }
      if (state.view.tag === "Agents" && state.agentsSelectedConversation) {
        return { ...state, agentsSelectedConversation: null };
      }
      if (state.view.tag !== "Mail") {
        const next = {
          ...state,
          view: { tag: "Mail", filter: state.lastMailFilter },
          afterSend: transitionAfterSend(state.afterSend, { type: "AFTER_SEND_CLEAR" }),
          drawerOpen: false,
        };
        return syncQueueSelection(next, true);
      }
      if (state.selectedIds.length > 0 || state.bulkMode?.tag === "Selecting") {
        return { ...state, selectedIds: [], bulkMode: { tag: "Off" } };
      }
      if (state.afterSend.tag !== "Idle") {
        return syncQueueSelection(
          {
            ...state,
            afterSend: transitionAfterSend(state.afterSend, { type: "AFTER_SEND_CLEAR" }),
            activeThreadId: null,
          },
          false,
        );
      }
      return state;
    }

    case "MOVE_SELECTION": {
      if (state.view.tag !== "Mail") return state;
      const list = visibleThreads(state);
      if (!list.length || !Number.isInteger(action.delta) || !action.delta) return state;
      // An answered request can stay in the reader after it left this list. The next row then has its old place.
      const gone = state.activeThreadId && !list.some((t) => t.id === state.activeThreadId);
      const from = gone && action.delta > 0 ? state.selectedIndex - 1 : state.selectedIndex;
      const nextIdx = state.linkHold.tag === 'Held'
        ? (action.delta < 0 ? list.length - 1 : 0)
        : clampIndex(from + action.delta, list.length);
      const activeThreadId = list[nextIdx]?.id || null;
      return {
        ...state,
        afterSend: transitionAfterSend(state.afterSend, { type: "AFTER_SEND_CLEAR" }),
        selectedIndex: nextIdx,
        activeThreadId,
        view: state.viewport === 'split' ? { tag: 'Mail', filter: state.view.filter, readingId: activeThreadId } : state.view,
      };
    }

    case "SET_SELECTION": {
      if (state.view.tag !== "Mail") return state;
      const list = visibleThreads(state);
      const nextIdx = clampIndex(action.index || 0, list.length);
      return {
        ...state,
        afterSend: transitionAfterSend(state.afterSend, { type: "AFTER_SEND_CLEAR" }),
        selectedIndex: nextIdx,
        activeThreadId: list[nextIdx]?.id || null,
      };
    }

    case "BULK_MODE_ENTER":
    case "BULK_MODE_EXIT":
    case "BULK_TOGGLE":
    case "BULK_SELECT_ALL":
    case "BULK_CLEAR":
      return transitionBulkMode(state, action);

    case "SET_LIST_WIDTH": {
      return { ...state, listWidth: clampListWidth(action.width) };
    }

    case "PALETTE_OPEN":
      return state.palette.tag === "Open" || isSignedOut(state)
        ? state
        : { ...state, palette: { tag: "Open" }, drawerOpen: false };

    case "PALETTE_CLOSE":
      return state.palette.tag === "Closed" ? state : { ...state, palette: { tag: "Closed" } };

    case "PALETTE_TOGGLE":
      return isSignedOut(state) ? state : {
        ...state,
        palette: state.palette.tag === "Open" ? { tag: "Closed" } : { tag: "Open" },
        drawerOpen: false,
      };

    case "DRAWER_TOGGLE":
      if (
        state.viewport !== "tablet" ||
        state.view.tag === "Thread" ||
        state.view.tag === "Artifact" ||
        state.palette.tag === "Open"
      ) {
        return state;
      }
      return { ...state, drawerOpen: !state.drawerOpen };

    case "DRAWER_CLOSE":
      return state.drawerOpen ? { ...state, drawerOpen: false } : state;

    case "SET_THEME": {
      if (!THEME_SET.has(action.theme)) return state;
      return { ...state, theme: action.theme, themePreset: action.presetId ?? state.themePreset };
    }

    case "SET_THEME_PRESET": {
      const next = typeof action.presetId === "string" ? action.presetId.trim() : "";
      if (!next) return state;
      return { ...state, themePreset: next };
    }

    case "SET_CUSTOM_THEME": {
      const scheme = action.scheme || null;
      return {
        ...state,
        customTheme: scheme,
        themePreset: scheme ? "custom" : state.themePreset === "custom" ? "letterpress" : state.themePreset,
      };
    }

    case "HIGHLIGHT_AGENT": {
      const handle = typeof action.handle === "string" && action.handle.trim() ? action.handle.trim() : null;
      return state.highlightedAgent === handle ? state : { ...state, highlightedAgent: handle };
    }

    case "THREAD_MESSAGES_LOADED": {
      const { threadId, expected, asked, messages, reads } = action;
      const latest = state.threads.find(t => t.id === threadId);
      if (state.sync.tag === 'AuthRequired' || !acceptsTimeline(expected, latest, messages)) return state;
      const threads = updateThreadById(state.threads, threadId, t => ({ ...t, messages: [...messages], reads: Array.isArray(reads) ? reads : t.reads }));
      const timeline = transitionTimeline(timelineOf(state, threadId), { type: 'LOADED', asked });
      return { ...state, threads, timelines: { ...state.timelines, [threadId]: timeline } };
    }

    // Without a thread, the page missed events, so the posts of each thread can be old.
    case "TIMELINES_CHANGED": {
      const timelines = { ...state.timelines };
      for (const { id } of state.threads) {
        if (action.threadId == null || action.threadId === id) timelines[id] = transitionTimeline(timelineOf(state, id), { type: 'CHANGED' });
      }
      return { ...state, timelines };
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

    case "SYNC_AUTH_REQUIRED": {
      const idleSearch = { tag: "Search", phase: "Idle", query: "" };
      const nextView =
        state.view.tag === "Search"
          ? idleSearch
          : state.view.tag === "Artifact"
            ? { tag: "Mail", filter: state.lastMailFilter }
            : state.view;
      return {
        ...state,
        sync: { tag: "AuthRequired" },
        signInPending: true,
        // The next reader can be another person, or nobody.
        threads: [],
        trashedThreads: [],
        timelines: {},
        peers: [],
        peersLoaded: false,
        activity: [],
        selectedIds: [],
        bulkMode: { tag: "Off" },
        selectedIndex: 0,
        agentsFilterHandle: null,
        highlightedAgent: null,
        notice: state.notice.undo ? { tag: "None" } : state.notice,
        artifactReads: { tag: 'Idle' },
        viewer: null,
        ...UNKNOWN_PASSWORD_STATUS,
        topicFilter: 'all',
        drawerOpen: false,
        palette: { tag: "Closed" },
        lastSearch: idleSearch,
        view: nextView,
        afterSend: transitionAfterSend(state.afterSend, { type: "AFTER_SEND_CLEAR" }),
      };
    }

    case "AFTER_SEND_HOLD": {
      const existsActive = state.threads.some(
        (t) => t.id === action.threadId && t.trashed_at == null,
      );
      if (!existsActive) return state;
      const afterSend = transitionAfterSend(state.afterSend, action);
      if (afterSend === state.afterSend) return state;
      return syncQueueSelection({ ...state, afterSend }, true);
    }


    case "AFTER_SEND_CLEAR": {
      const afterSend = transitionAfterSend(state.afterSend, action);
      if (afterSend === state.afterSend) return state;
      return syncQueueSelection({ ...state, afterSend }, true);
    }

    case "AFTER_SEND_RELEASE": {
      if (state.afterSend.tag !== "Holding") return state;
      if (action.threadId && state.afterSend.threadId !== action.threadId) return state;
      const releasedId = state.afterSend.threadId;
      const afterSend = transitionAfterSend(state.afterSend, action);
      const base = { ...state, afterSend };
      const list = visibleThreads(base);

      if (state.view.tag === "Thread") {
        const remaining = list.filter((t) => t.id !== releasedId);
        if (remaining.length > 0) {
          const nextThread = remaining[clampIndex(state.selectedIndex, remaining.length)] || remaining[0];
          const nextIdx = list.findIndex((t) => t.id === nextThread.id);
          return {
            ...base,
            view: { tag: "Thread", id: nextThread.id },
            activeThreadId: nextThread.id,
            selectedIndex: nextIdx >= 0 ? nextIdx : 0,
          };
        }
        return syncQueueSelection(
          {
            ...base,
            view: { tag: "Mail", filter: state.lastMailFilter },
            activeThreadId: null,
            selectedIndex: 0,
          },
          false,
        );
      }

      if (state.view.tag === "Mail") {
        if (list.every((t) => t.id !== releasedId)) {
          return syncQueueSelection({ ...base, activeThreadId: null }, false);
        }
        const remaining = list.filter((t) => t.id !== releasedId);
        const nextThread = remaining[clampIndex(state.selectedIndex, remaining.length)] || remaining[0] || null;
        if (nextThread) {
          const nextIdx = list.findIndex((t) => t.id === nextThread.id);
          return {
            ...base,
            selectedIndex: nextIdx >= 0 ? nextIdx : 0,
            activeThreadId: nextThread.id,
          };
        }
        return syncQueueSelection(base, true);
      }

      return base;
    }

    case "SYNC_OFFLINE":
      return { ...state, sync: { tag: "Offline", error: String(action.error || "offline") } };

    case "SYNC_ERROR":
      return { ...state, sync: { tag: "Error", error: String(action.error || "sync error") } };

    case "NOTICE_INFO":
      return {
        ...state,
        notice: {
          tag: "Info",
          text: String(action.text || ""),
          undo: action.undo || null,
        },
      };

    case "NOTICE_ERROR":
      return { ...state, notice: { tag: "Error", text: String(action.text || "") } };

    case "NOTICE_CLEAR":
      return state.notice.tag === "None" ? state : { ...state, notice: { tag: "None" } };

    default:
      return state;
  }
}

export function mapKeyToAction(state, keyEvent) {
  if (!keyEvent) return null;
  const key = keyEvent.key;
  const mod = Boolean(keyEvent.metaKey || keyEvent.ctrlKey);
  if (state.drawerOpen) return key === "Escape" ? { type: "DRAWER_CLOSE" } : null;

  // The sign-in screen covers the topics of the last reader: no key opens or changes them.
  if (isSignedOut(state) && key !== "Escape") return null;

  if (mod && !keyEvent.altKey && !keyEvent.shiftKey && String(key || "").toLowerCase() === "k") {
    return { type: "PALETTE_TOGGLE" };
  }

  if (state.palette?.tag === "Open") {
    if (key === "Escape") return { type: "PALETTE_CLOSE" };
    return null;
  }

  if (mod || keyEvent.altKey) {
    return null;
  }

  if (key === "Escape") {
    if (!keyEvent.inEditable && state.selectedIds?.length > 0 && state.view.tag === "Mail") {
      return { type: "BULK_CLEAR" };
    }
    return { type: "CLOSE_OR_BACK" };
  }
  if (keyEvent.inEditable) {
    return null;
  }
  if (key === "/") {
    return { type: "OPEN_SEARCH", query: "" };
  }

  if (state.view.tag === "Mail") {
    const list = visibleThreads(state);
    const listActive = list[state.selectedIndex] || null;
    const active = activeThreadOf(state);
    const isTrash = state.view.filter === "trash";
    if (key === "j") return { type: "MOVE_SELECTION", delta: 1 };
    if (key === "k") return { type: "MOVE_SELECTION", delta: -1 };
    if (key === "Enter" && active) return { type: "OPEN_THREAD", id: active.id };
    if (!isTrash) {
      // Check only the row that is on screen, never a stale list index.
      if (key === "x" && listActive && listActive.id === active?.id) return { type: "BULK_TOGGLE", id: listActive.id };
      if (isBulkSelecting(state) && !state.selectedIds.length) return null;
      if (active && active.trashed_at == null && mayActOn(state, active.id)) {
        if (key === "s") return { type: "COMMAND_THREAD", id: active.id, action: "snooze" };
        if (key === "Delete" || key === "Backspace" || key === "#") {
          return { type: "TRASH_REQUEST", id: active.id };
        }
      }
    }
    return null;
  }

  if (state.view.tag === "Thread" && (state.linkHold.tag === 'None' || state.linkHold.tag === 'Bound') && mayActOn(state, state.view.id)) {
    const isTrashed = state.trashedThreads?.some((t) => t.id === state.view.id);
    if (!isTrashed) {
      if (key === "s") return { type: "COMMAND_THREAD", id: state.view.id, action: "snooze" };
      if (key === "Delete" || key === "Backspace" || key === "#") {
        return { type: "TRASH_REQUEST", id: state.view.id };
      }
    }
  }

  return null;
}

const DEEP_LINK_ID_RE = /^[A-Za-z0-9_-]{1,128}$/;

// Decode only valid ASCII escapes, one by one, so a broken escape elsewhere in the
// address cannot keep an encoded slash or route name hidden. Repeat until nothing
// changes, so a route encoded many times is found too. Each pass that changes the
// text makes it shorter, so the loop ends.
function decodeHash(hash) {
  const ascii = run => run.replace(/%([0-7][0-9a-f])/gi, (_, hex) => String.fromCharCode(parseInt(hex, 16)));
  let text = hash;
  for (;;) {
    // A valid UTF-8 run (a no-break space, for example) decodes whole; a broken run
    // decodes only its ASCII escapes.
    const next = text.replace(/(?:%[0-9a-f]{2})+/gi, run => {
      try {
        return decodeURIComponent(run);
      } catch (error) {
        if (error instanceof URIError) return ascii(run);
        throw error;
      }
    });
    if (next === text) return text;
    text = next;
  }
}

export function parseHashDeepLink(hash) {
  const trimmed = String(hash || "").trim();
  const mThread = trimmed.match(/^#\/?thread\/([A-Za-z0-9_-]{1,128})$/);
  if (mThread) return { kind: "thread", id: mThread[1] };
  const mArt = trimmed.match(/^#\/?artifact\/([A-Za-z0-9_-]{1,128})$/);
  if (mArt) return { kind: "artifact", id: mArt[1] };
  // Any other thread or artifact address (a query, an encoded or doubled slash, a
  // trailing slash, another case) is a broken link, never plain Mail. A page anchor
  // such as #thread-intro or #artifacts stays an anchor.
  // The route name ends at any character that cannot continue a word: a broken
  // escape ('%'), a decoded space or dot, a slash. #threads and #thread-intro stay anchors.
  // Any characters that are not letters or digits before the name (spaces of any
  // kind, slashes, a second '#') are part of a broken route too.
  const route = /^#[^A-Za-z0-9]*(?:thread|artifact)(?![A-Za-z0-9_-])/i;
  const decoded = decodeHash(trimmed);
  if (route.test(trimmed) || route.test(decoded)) return { kind: 'malformed' };
  // An escape can also join the route name to the next character (%30 before an ID
  // that starts with 0), or leave a digit before it (%2thread). A real page anchor
  // needs no escape to name a route.
  if (trimmed.includes('%') && /^#[^A-Za-z]{0,16}(?:thread|artifact)/i.test(decoded)) return { kind: 'malformed' };
  // With any escape in the address, look at its letters only: in what the escapes
  // decode to, and in what is left when each escape (valid or broken, with up to two
  // letters or digits) is dropped. A route name at the start, also one that an escape
  // took the first letter of (%2a before "rtifact"), is a broken route.
  if (trimmed.includes('%') && escapeForms(trimmed).some(namesRoute)) return { kind: 'malformed' };
  // A route name right after the leading slash, joined to an ID (#/thread01a2) or
  // before a post address (#thread01a2/post/p-1), is a broken route too. So is a name
  // joined to an ID without any slash (#thread01a2f3c4-...); #artifact2 stays an anchor.
  if (/^#\/+(?:thread|artifact)/i.test(trimmed) || /^#[^A-Za-z0-9]*thread[^/]*\/post\//i.test(trimmed) ||
    /^#[^A-Za-z0-9]*(?:thread|artifact)[0-9][A-Za-z0-9_-]{3,}/i.test(trimmed)) {
    return { kind: 'malformed' };
  }
  return null;
}

// The forms an escaped text can take: decoded, and with each escape dropped, either
// with up to two letters or digits after it (%ZZ, %2a) or only with hex digits after
// it, so that a broken escape inside a name (t%Fhread) keeps the letter after it.
function escapeForms(text) {
  const decoded = decodeHash(text);
  const drop = value => [value.replace(/%[0-9A-Za-z]{0,2}/g, ''), value.replace(/%[0-9A-Fa-f]{0,2}/g, '')];
  return [text, decoded, ...drop(text), ...drop(decoded)];
}

function namesRoute(text) {
  return /^(?:t?hread|a?rtifact)/i.test(text.replace(/[^A-Za-z]/g, ''));
}

// A query key that names the artifact link in another form (another case, an escaped
// "=", a space, a broken escape, an escape encoded again) is a broken artifact link,
// never plain Mail.
export function isArtifactQueryKey(key) {
  const text = String(key);
  return /^artifact/i.test(text.replace(/[^A-Za-z]/g, '')) ||
    escapeForms(text).some(form => /^a?rtifact/i.test(form.replace(/[^A-Za-z]/g, '')));
}

export function hasArtifactQuery(search) {
  return [...new URLSearchParams(String(search || '')).keys()].some(isArtifactQueryKey);
}

export function parseDeepLinkLocation(search, hash) {
  const fromHash = parseHashDeepLink(hash);
  if (fromHash) return fromHash;
  const qs = new URLSearchParams(String(search || ""));
  const qArt = (qs.get("artifact") || "").trim();
  if (qArt && DEEP_LINK_ID_RE.test(qArt)) {
    return { kind: "artifact", id: qArt };
  }
  return null;
}
