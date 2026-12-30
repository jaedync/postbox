/**
 * Pure `/inbox` GTD TUI state machine, deterministic renderer, and Pi overlay adapter.
 *
 * Closed view union:
 * - BucketList
 * - ThreadDetail { threadId, scrollOffset }
 * - ComposeReply { threadId, draft }
 * - SnoozePicker { threadId, selectedPresetIndex }
 * - AttachmentNumber { threadId, scrollOffset, digits, choices }
 * - AttachmentDetail { threadId, artifactId, scrollOffset }
 *
 * Closed load union for a thread's messages and attachments: Loading |
 * LoadingAgain | Loaded | Failed. News during a load makes it LoadingAgain:
 * the thread loads once more when the answer lands. One attachment: Loading |
 * Loaded | Failed. Only `reduceInboxTui` changes them.
 *
 * Closed list refresh union: Idle | Loading | LoadingAgain. A refresh asked
 * for during a load runs once after it, so events never stack list requests.
 *
 * Closed jump union: None | Pending { threadId }. A thread opened from the
 * list jumps to its first new message once, after its first load lands.
 */
import { attachmentSummary, attachmentsDir, readArtifact, shortSrc } from "./attachments.mjs";
import { createMarkdownBudget, isRawRow, markdownRows } from "./markdown_host.mjs";
import { attachmentRows } from "./message_view.mjs";
import { peerDisplayName, senderForHandle } from "./peer_names.mjs";
import {
  agentName,
  capText,
  createPaint,
  displayPath,
  flatText,
  formatClock,
  padText,
  renderSegs,
  renderSplit,
  sanitizeText,
  shortId,
  textWidth,
  wrapSegs,
} from "./render_text.mjs";

export const BUCKETS = Object.freeze(["inbox", "working", "snoozed", "settled"]);

export const SNOOZE_PRESETS = Object.freeze([
  Object.freeze({ label: "15 minutes", seconds: 900 }),
  Object.freeze({ label: "1 hour", seconds: 3600 }),
  Object.freeze({ label: "4 hours", seconds: 14_400 }),
  Object.freeze({ label: "Tomorrow (24h)", seconds: 86_400 }),
]);

/**
 * Map a Postbox thread phase into one of the four GTD buckets.
 * @param {string | undefined | null} phase
 * @returns {"inbox" | "working" | "snoozed" | "settled"}
 */
export function bucketForPhase(phase) {
  switch (phase) {
    case "working":
      return "working";
    case "snoozed":
      return "snoozed";
    case "settled":
      return "settled";
    case "inbox":
    case "waiting_agent":
    default:
      return "inbox";
  }
}

/**
 * Return threads belonging to a GTD bucket.
 * @param {readonly object[]} threads
 * @param {"inbox" | "working" | "snoozed" | "settled"} bucket
 */
export function threadsInBucket(threads, bucket) {
  return threads.filter((t) => bucketForPhase(t?.record?.state?.phase) === bucket);
}

/**
 * Create the initial `/inbox` TUI state.
 * @param {readonly object[]} [threads]
 */
export function createInboxTuiState(threads = [], opts = {}) {
  return Object.freeze({
    viewState: Object.freeze({ view: "BucketList" }),
    activeBucket: "inbox",
    selectedIndex: 0,
    threads: Object.freeze([...threads]),
    statusMessage: null,
    /** threadId -> Loading | Loaded { messages, attachments } | Failed { error } */
    threadData: Object.freeze({}),
    /** artifactId -> Loading | Loaded { read } | Failed { error } */
    artifactData: Object.freeze({}),
    /** threadId -> updated_at when this session last opened it */
    seen: Object.freeze({ ...(opts.seen ?? {}) }),
    /** Threads that sent this session a Postbox event. */
    news: Object.freeze([...(opts.news ?? [])]),
    /** threadId -> Unix seconds of the first event since it was last opened (feed time). */
    newsAt: Object.freeze({ ...(opts.newsAt ?? {}) }),
    /** threadId -> the seen value before the current visit, to mark new messages */
    since: Object.freeze({}),
    /** Counter for load tokens: only the answer to the newest load of an entry is used. */
    loads: 0,
    /** Idle | Loading { token, message } | LoadingAgain { token, message } */
    list: Object.freeze({ phase: "Idle" }),
    /** None | Pending { threadId } */
    jump: Object.freeze({ phase: "None" }),
  });
}

/**
 * An event reaches this session a little after its message was written, and
 * the hub clock can differ from ours: a thread never opened marks as new the
 * messages written up to this long before its first event.
 */
export const NEWS_SLACK_SECONDS = 60;

/** Ask for the thread list; during a load, ask once more after it. */
function refreshList(state, message = null) {
  const list = state.list;
  if (list.phase === "Loading" || list.phase === "LoadingAgain") {
    return {
      state: Object.freeze({ ...state, list: Object.freeze({ phase: "LoadingAgain", token: list.token, message: message ?? list.message }) }),
      effects: [],
    };
  }
  const token = state.loads + 1;
  return {
    state: Object.freeze({ ...state, loads: token, list: Object.freeze({ phase: "Loading", token, message }) }),
    effects: [{ type: "LoadThreads", token }],
  };
}

function updatedAtOf(state, threadId) {
  return Number(findThreadById(state.threads, threadId)?.updated_at) || 0;
}

/** A Loading entry with the next token. */
function startLoad(state, extra = {}) {
  const token = state.loads + 1;
  return { token, entry: Object.freeze({ phase: "Loading", token, ...extra }) };
}

// Keep direct digit shortcuts. Larger lists also accept a full attachment number.
const DIRECT_KEYS = 9;

/** A thread is new when it sent an unviewed event, or it changed after this session last opened it. */
export function isNewThread(state, thread) {
  if ((state.news ?? []).includes(thread?.id)) return true;
  const seen = state.seen?.[thread?.id];
  if (seen === undefined) return false;
  const updated = Number(thread?.updated_at) || 0;
  return updated > seen;
}

/** The thread is seen up to `at` when this load lands, if it is on screen then (see ThreadLoaded). */
function openThread(state, thread) {
  const updated = Number(thread.updated_at) || 0;
  const { token, entry } = startLoad(state, { previous: loadedOf(state.threadData[thread.id]), at: updated, open: true });
  // Never opened: what came with or just before its first event is new.
  const newsAt = Object.hasOwn(state.newsAt ?? {}, thread.id) ? state.newsAt[thread.id] : null;
  const since = state.seen?.[thread.id] ?? (Number.isFinite(newsAt) ? newsAt - NEWS_SLACK_SECONDS : null);
  return {
    state: Object.freeze({
      ...state,
      viewState: Object.freeze({ view: "ThreadDetail", threadId: thread.id, scrollOffset: 0 }),
      statusMessage: null,
      since: Object.freeze({ ...state.since, [thread.id]: since }),
      threadData: Object.freeze({ ...state.threadData, [thread.id]: entry }),
      loads: token,
      jump: Object.freeze({ phase: "None" }),
    }),
    effects: [{ type: "LoadThread", threadId: thread.id, token, open: true }],
  };
}

/**
 * Load a thread again; its last data stays on screen while it loads. `at` is
 * the thread's updated_at when the load starts: once it lands, the thread is
 * seen up to there, and newer news loads it again.
 */
function reloadThread(state, threadId) {
  const current = state.threadData[threadId];
  if (current?.phase === "Loading" || current?.phase === "LoadingAgain") {
    // One load at a time: this one loads again when it lands.
    if (current.phase === "LoadingAgain") return { state, effects: [] };
    return {
      state: Object.freeze({ ...state, threadData: Object.freeze({ ...state.threadData, [threadId]: Object.freeze({ ...current, phase: "LoadingAgain" }) }) }),
      effects: [],
    };
  }
  const { token, entry } = startLoad(state, { previous: loadedOf(state.threadData[threadId]), at: updatedAtOf(state, threadId) });
  return {
    state: Object.freeze({ ...state, threadData: Object.freeze({ ...state.threadData, [threadId]: entry }), loads: token }),
    effects: [{ type: "LoadThread", threadId, token }],
  };
}

/**
 * The thread the user has on screen: its view, one of its attachments, or a
 * reply or snooze opened from it. A reply or snooze opened from the list
 * shows only the slug, so it does not count. Null otherwise.
 */
function shownThreadId(view) {
  if (["ThreadDetail", "AttachmentDetail", "AttachmentNumber"].includes(view.view)) return view.threadId;
  if ((view.view === "ComposeReply" || view.view === "SnoozePicker") && view.returnTo === "ThreadDetail") return view.threadId;
  return null;
}

const isLoading = (entry) => entry?.phase === "Loading" || entry?.phase === "LoadingAgain";
const isRecord = (value) => Boolean(value) && typeof value === "object" && !Array.isArray(value);
/** At most this many threads are kept as news. */
const MAX_NEWS = 500;

function loadedOf(entry) {
  if (entry?.phase === "Loaded") return entry;
  return entry?.previous ?? null;
}

/** The attachments a thread view lists, from the last load. */
export function threadAttachments(state, threadId) {
  return loadedOf(state.threadData?.[threadId])?.attachments ?? [];
}

function clampIndex(index, length) {
  if (length <= 0) return 0;
  return Math.max(0, Math.min(index, length - 1));
}

function selectedThread(state) {
  const list = threadsInBucket(state.threads, state.activeBucket);
  if (list.length === 0) return null;
  return list[clampIndex(state.selectedIndex, list.length)] ?? null;
}

function switchBucket(state, bucket) {
  const list = threadsInBucket(state.threads, bucket);
  return Object.freeze({
    ...state,
    viewState: Object.freeze({ view: "BucketList" }),
    activeBucket: bucket,
    selectedIndex: clampIndex(0, list.length),
    statusMessage: null,
  });
}

function reduceBucketListKey(state, key) {
  const items = threadsInBucket(state.threads, state.activeBucket);
  const current = selectedThread(state);

  if (key === "j" || key === "ArrowDown") {
    return {
      state: Object.freeze({ ...state, selectedIndex: clampIndex(state.selectedIndex + 1, items.length) }),
      effects: [],
    };
  }
  if (key === "k" || key === "ArrowUp") {
    return {
      state: Object.freeze({ ...state, selectedIndex: clampIndex(state.selectedIndex - 1, items.length) }),
      effects: [],
    };
  }
  if (key === "Tab") {
    const nextIdx = (BUCKETS.indexOf(state.activeBucket) + 1) % BUCKETS.length;
    return { state: switchBucket(state, BUCKETS[nextIdx]), effects: [] };
  }
  if (key === "ShiftTab") {
    const prevIdx = (BUCKETS.indexOf(state.activeBucket) - 1 + BUCKETS.length) % BUCKETS.length;
    return { state: switchBucket(state, BUCKETS[prevIdx]), effects: [] };
  }
  if (key === "1" || key === "2" || key === "3" || key === "4") {
    return { state: switchBucket(state, BUCKETS[Number(key) - 1]), effects: [] };
  }
  if (key === "q" || key === "Escape") {
    return { state, effects: [{ type: "Close" }] };
  }
  if (key === "R") {
    return refreshList(Object.freeze({ ...state, statusMessage: "Refreshing…" }), "Refreshed.");
  }
  if (!current) {
    return { state, effects: [] };
  }
  if (key === "Enter") {
    return openThread(state, current);
  }
  if (key === "c") {
    return { state, effects: [{ type: "ClaimThread", threadId: current.id }] };
  }
  if (key === "e") {
    return { state, effects: [{ type: "SettleThread", threadId: current.id }] };
  }
  if (key === "s") {
    return {
      state: Object.freeze({
        ...state,
        viewState: Object.freeze({ view: "SnoozePicker", threadId: current.id, selectedPresetIndex: 0, returnTo: "BucketList" }),
        statusMessage: null,
      }),
      effects: [],
    };
  }
  if (key === "r") {
    return {
      state: Object.freeze({
        ...state,
        viewState: Object.freeze({ view: "ComposeReply", threadId: current.id, draft: "", returnTo: "BucketList" }),
        statusMessage: null,
      }),
      effects: [],
    };
  }
  return { state, effects: [] };
}

function openAttachment(state, choices, key) {
  const { threadId } = state.viewState;
  const att = choices[Number(key) - 1];
  if (!att) return { state: Object.freeze({ ...state, statusMessage: `No attachment ${key}.` }), effects: [] };
  const { token, entry } = startLoad(state);
  return {
    state: Object.freeze({
      ...state,
      viewState: Object.freeze({ view: "AttachmentDetail", threadId, artifactId: att.id, scrollOffset: 0 }),
      statusMessage: null,
      artifactData: Object.freeze({ ...state.artifactData, [att.id]: entry }),
      loads: token,
    }),
    effects: [{ type: "LoadArtifact", artifactId: att.id, token }],
  };
}

function reduceAttachmentNumberKey(state, key) {
  const { threadId, scrollOffset, digits, choices } = state.viewState;
  if (key === "Escape" || key === "q") {
    return { state: Object.freeze({ ...state, viewState: Object.freeze({ view: "ThreadDetail", threadId, scrollOffset }), statusMessage: null }), effects: [] };
  }
  if (key === "Enter" && digits) return openAttachment(state, choices, digits);
  const next = key === "Backspace" ? digits.slice(0, -1) : /^\d+$/.test(key) ? digits + key : digits;
  if (next.length > String(choices.length).length) return { state, effects: [] };
  return { state: Object.freeze({ ...state, viewState: Object.freeze({ ...state.viewState, digits: next }), statusMessage: null }), effects: [] };
}

function reduceThreadDetailKey(state, key) {
  const { threadId, scrollOffset } = state.viewState;
  const choices = threadAttachments(state, threadId);
  if (/^[1-9]$/.test(key)) return openAttachment(state, choices, key);
  if (key === "#" && choices.length > DIRECT_KEYS) {
    // Bind numbers to the visible list even if a refresh reorders the attachments.
    const viewState = Object.freeze({ view: "AttachmentNumber", threadId, scrollOffset, choices, digits: "" });
    return { state: Object.freeze({ ...state, viewState, statusMessage: null }), effects: [] };
  }
  if (key === "R") {
    const next = reloadThread(state, threadId);
    const listed = refreshList(Object.freeze({ ...next.state, statusMessage: "Refreshing…" }), "Refreshed.");
    return { state: listed.state, effects: [...next.effects, ...listed.effects] };
  }
  if (key === "q" || key === "Escape") {
    return {
      state: Object.freeze({ ...state, viewState: Object.freeze({ view: "BucketList" }), statusMessage: null }),
      effects: [],
    };
  }
  if (SCROLL_KEYS.has(key)) {
    return { state: withScroll(state, scrolled(scrollOffset, key)), effects: [] };
  }
  if (key === "c") {
    return { state, effects: [{ type: "ClaimThread", threadId }] };
  }
  if (key === "e") {
    return { state, effects: [{ type: "SettleThread", threadId }] };
  }
  if (key === "s") {
    return {
      state: Object.freeze({
        ...state,
        viewState: Object.freeze({ view: "SnoozePicker", threadId, selectedPresetIndex: 0, returnTo: "ThreadDetail" }),
        statusMessage: null,
      }),
      effects: [],
    };
  }
  if (key === "r") {
    return {
      state: Object.freeze({
        ...state,
        viewState: Object.freeze({ view: "ComposeReply", threadId, draft: "", returnTo: "ThreadDetail" }),
        statusMessage: null,
      }),
      effects: [],
    };
  }
  return { state, effects: [] };
}

/** Keys with a name; any other key without control characters is text. */
const NAMED_KEYS = new Set(["Enter", "Tab", "ShiftTab", "Escape", "ArrowUp", "ArrowDown", "Backspace", "PageUp", "PageDown"]);
const MAX_DRAFT = 8000;

/** Back to where ComposeReply or SnoozePicker opened from. */
function returnFrom(state) {
  const { threadId, returnTo } = state.viewState;
  const view = returnTo === "ThreadDetail"
    ? Object.freeze({ view: "ThreadDetail", threadId, scrollOffset: 0 })
    : Object.freeze({ view: "BucketList" });
  return Object.freeze({ ...state, viewState: view, statusMessage: null });
}

function reduceComposeReplyKey(state, key) {
  const { threadId, draft, returnTo } = state.viewState;
  if (key === "Escape") {
    return { state: returnFrom(state), effects: [] };
  }
  if (key === "Enter") {
    const trimmed = draft.trim();
    if (trimmed.length === 0) {
      return {
        state: Object.freeze({ ...state, statusMessage: "Reply cannot be empty." }),
        effects: [],
      };
    }
    // After a reply the thread opens, so the reply shows when it lands.
    const thread = findThreadById(state.threads, threadId);
    if (returnTo !== "ThreadDetail" && thread) {
      const opened = openThread(state, thread);
      return { state: opened.state, effects: [{ type: "SubmitReply", threadId, body: trimmed }, ...opened.effects] };
    }
    return {
      state: Object.freeze({
        ...state,
        viewState: Object.freeze({ view: "ThreadDetail", threadId, scrollOffset: 0 }),
        statusMessage: null,
      }),
      effects: [{ type: "SubmitReply", threadId, body: trimmed }],
    };
  }
  if (key === "Backspace") {
    const chars = Array.from(draft);
    chars.pop();
    return {
      state: Object.freeze({
        ...state,
        viewState: Object.freeze({ ...state.viewState, draft: chars.join("") }),
      }),
      effects: [],
    };
  }
  // Typed text, any script. Pastes come as a Paste action.
  if (key && !NAMED_KEYS.has(key) && !/[\x00-\x09\x0b-\x1f\x7f-\x9f]/.test(key)) {
    return { state: appendDraft(state, key), effects: [] };
  }
  return { state, effects: [] };
}

/** Text added to the reply draft, up to MAX_DRAFT; a newline becomes a space. */
function appendDraft(state, text) {
  const draft = state.viewState.draft;
  const add = text.replace(/\n+/g, " ");
  const next = Array.from(draft + add).slice(0, MAX_DRAFT).join("");
  return Object.freeze({
    ...state,
    viewState: Object.freeze({ ...state.viewState, draft: next }),
    statusMessage: next.length < (draft + add).length ? "The reply is at its length limit." : null,
  });
}

const PASTE_START = "\x1b[200~";
const PASTE_END = "\x1b[201~";

/**
 * The text of a bracketed paste, as Pi sends it to a component, or null when
 * the input is not a paste. CRLF, tabs and control characters are cleaned.
 * @param {string} data
 * @returns {string | null}
 */
export function pasteText(data) {
  if (typeof data !== "string" || !data.startsWith(PASTE_START)) return null;
  const body = data.slice(PASTE_START.length);
  const end = body.lastIndexOf(PASTE_END);
  return sanitizeText((end >= 0 ? body.slice(0, end) : body).replace(/\r\n?/g, "\n"));
}

function reduceSnoozePickerKey(state, key) {
  const { threadId, selectedPresetIndex } = state.viewState;
  if (key === "q" || key === "Escape") {
    return { state: returnFrom(state), effects: [] };
  }
  if (key === "j" || key === "ArrowDown") {
    return {
      state: Object.freeze({
        ...state,
        viewState: Object.freeze({
          ...state.viewState,
          selectedPresetIndex: clampIndex(selectedPresetIndex + 1, SNOOZE_PRESETS.length),
        }),
      }),
      effects: [],
    };
  }
  if (key === "k" || key === "ArrowUp") {
    return {
      state: Object.freeze({
        ...state,
        viewState: Object.freeze({
          ...state.viewState,
          selectedPresetIndex: clampIndex(selectedPresetIndex - 1, SNOOZE_PRESETS.length),
        }),
      }),
      effects: [],
    };
  }
  if (key === "1" || key === "2" || key === "3" || key === "4") {
    const idx = clampIndex(Number(key) - 1, SNOOZE_PRESETS.length);
    const preset = SNOOZE_PRESETS[idx];
    return {
      state: Object.freeze({ ...state, viewState: Object.freeze({ view: "BucketList" }), statusMessage: null }),
      effects: [{ type: "SnoozeThread", threadId, durationSeconds: preset.seconds }],
    };
  }
  if (key === "Enter") {
    const preset = SNOOZE_PRESETS[clampIndex(selectedPresetIndex, SNOOZE_PRESETS.length)];
    return {
      state: Object.freeze({ ...state, viewState: Object.freeze({ view: "BucketList" }), statusMessage: null }),
      effects: [{ type: "SnoozeThread", threadId, durationSeconds: preset.seconds }],
    };
  }
  return { state, effects: [] };
}

/** Keys that scroll a thread or an attachment. The overlay clamps the offset to the content. */
const SCROLL_KEYS = new Set(["j", "ArrowDown", "k", "ArrowUp", " ", "PageDown", "PageUp", "g", "G"]);
const PAGE = 10;

function scrolled(offset, key) {
  switch (key) {
    case "j": case "ArrowDown": return offset + 1;
    case "k": case "ArrowUp": return offset - 1;
    case " ": case "PageDown": return offset + PAGE;
    case "PageUp": return offset - PAGE;
    case "g": return 0;
    case "G": return Number.MAX_SAFE_INTEGER;
    default: return offset;
  }
}

/** Set the scroll offset of a thread or attachment view; other views do not change. */
function withScroll(state, offset) {
  const view = state.viewState;
  if (view.view !== "ThreadDetail" && view.view !== "AttachmentDetail") return state;
  const next = Number.isFinite(offset) ? Math.min(Number.MAX_SAFE_INTEGER, Math.max(0, Math.floor(offset))) : view.scrollOffset;
  if (next === view.scrollOffset) return state;
  return Object.freeze({ ...state, viewState: Object.freeze({ ...view, scrollOffset: next }) });
}

function reduceAttachmentDetailKey(state, key) {
  const { threadId, scrollOffset } = state.viewState;
  if (key === "q" || key === "Escape") {
    return {
      state: Object.freeze({ ...state, viewState: Object.freeze({ view: "ThreadDetail", threadId, scrollOffset: 0 }), statusMessage: null }),
      effects: [],
    };
  }
  if (SCROLL_KEYS.has(key)) {
    return { state: withScroll(state, scrolled(scrollOffset, key)), effects: [] };
  }
  return { state, effects: [] };
}

/** Only the answer to the newest load of an entry settles it. */
function tokenMatches(entry, token) {
  return (entry?.phase === "Loading" || entry?.phase === "LoadingAgain") && Number.isSafeInteger(token) && entry.token === token;
}

function settleLoad(map, id, entry) {
  return Object.freeze({ ...map, [id]: Object.freeze(entry) });
}

/**
 * Single pure transition function for `/inbox` GTD TUI state.
 * @param {object} state
 * @param {object} action
 * @returns {{ state: object, effects: object[] }}
 */
export function reduceInboxTui(state, action) {
  if (!action || typeof action !== "object") {
    return { state, effects: [] };
  }

  switch (action.type) {
    case "ThreadsLoaded": {
      // With a token, only the answer to the newest list load is used. Without one, the list is pushed in (tests, first load).
      const list = state.list;
      const tokened = action.token !== undefined;
      const current = (list.phase === "Loading" || list.phase === "LoadingAgain") && list.token === action.token;
      if (tokened && !current) return { state, effects: [] };
      // A broken hub answer must not break the overlay: only records with an id are threads.
      const threads = Object.freeze((Array.isArray(action.threads) ? action.threads : []).filter((t) => isRecord(t) && typeof t.id === "string" && t.id));
      const items = threadsInBucket(threads, state.activeBucket);
      // The selection follows its thread when a refresh reorders the list.
      const selectedId = selectedThread(state)?.id;
      const found = items.findIndex((t) => t.id === selectedId);
      let next = Object.freeze({
        ...state,
        threads,
        selectedIndex: found >= 0 ? found : clampIndex(state.selectedIndex, items.length),
        ...(tokened ? { list: Object.freeze({ phase: "Idle" }), ...(list.message ? { statusMessage: list.message } : {}) } : {}),
      });
      const effects = [];
      if (tokened && list.phase === "LoadingAgain") {
        const again = refreshList(next);
        next = again.state;
        effects.push(...again.effects);
      }
      // News on the thread on screen: load it. It counts as seen only when that load lands.
      // A load already out covers what was known when it started.
      const viewed = shownThreadId(next.viewState);
      const entry = viewed ? next.threadData[viewed] : null;
      const known = Math.max(next.seen?.[viewed] ?? -Infinity, isLoading(entry) ? Number(entry.at) || 0 : -Infinity);
      if (viewed && updatedAtOf(next, viewed) > known) {
        const reloaded = reloadThread(next, viewed);
        next = reloaded.state;
        effects.push(...reloaded.effects);
      }
      return { state: next, effects };
    }
    case "ThreadsLoadFailed": {
      const list = state.list;
      if (!((list.phase === "Loading" || list.phase === "LoadingAgain") && list.token === action.token)) return { state, effects: [] };
      const failed = Object.freeze({ ...state, list: Object.freeze({ phase: "Idle" }), statusMessage: `Error: Could not refresh: ${String(action.error ?? "failed")}` });
      // A refresh asked for during the failed load still runs, once.
      return list.phase === "LoadingAgain" ? refreshList(failed) : { state: failed, effects: [] };
    }
    case "News": {
      // An event while the overlay is open: the thread is news until it is opened.
      if (typeof action.threadId !== "string" || !action.threadId) return { state, effects: [] };
      const news = state.news.includes(action.threadId) ? state.news : [...state.news, action.threadId].slice(-MAX_NEWS);
      // The earliest news time counts, as in the feed.
      const at = Number.isFinite(action.at) ? action.at : null;
      const earlier = at !== null && !(Object.hasOwn(state.newsAt, action.threadId) && state.newsAt[action.threadId] <= at);
      if (news === state.news && !earlier) return { state, effects: [] };
      let newsAt = state.newsAt;
      if (earlier || news !== state.news) {
        const keep = new Set(news);
        const next = {};
        for (const [k, v] of Object.entries(state.newsAt)) {
          if (keep.has(k)) next[k] = v;
        }
        if (earlier) next[action.threadId] = at;
        const keys = Object.keys(next);
        if (keys.length > MAX_NEWS) {
          for (const k of keys.slice(0, keys.length - MAX_NEWS)) delete next[k];
        }
        newsAt = Object.freeze(next);
      }
      return {
        state: Object.freeze({
          ...state,
          news: Object.freeze(news),
          newsAt,
        }),
        effects: [],
      };
    }
    case "RefreshList":
      return refreshList(state, typeof action.message === "string" ? action.message : null);
    case "ThreadLoaded": {
      const entry = state.threadData[action.threadId];
      if (!tokenMatches(entry, action.token)) return { state, effects: [] };
      // The jump is for the thread view on screen; a late load of a thread the user left does not take it.
      const onScreen = state.viewState.view === "ThreadDetail" && state.viewState.threadId === action.threadId;
      let next = Object.freeze({
        ...state,
        threadData: settleLoad(state.threadData, action.threadId, {
          phase: "Loaded",
          messages: Object.freeze((Array.isArray(action.messages) ? action.messages : []).filter(isRecord)),
          attachments: Object.freeze((Array.isArray(action.attachments) ? action.attachments : []).filter(isRecord)),
          warning: typeof action.warning === "string" && action.warning ? action.warning : null,
        }),
        ...(entry.open && onScreen ? { jump: Object.freeze({ phase: "Pending", threadId: action.threadId }) } : {}),
      });
      const effects = [];
      const viewed = shownThreadId(next.viewState) === action.threadId;
      const at = Number(entry.at) || 0;
      const needsReload = entry.phase === "LoadingAgain" || updatedAtOf(next, action.threadId) > at;
      const prevSeen = next.seen?.[action.threadId];
      const hasNews = next.news.includes(action.threadId) || Object.hasOwn(next.newsAt, action.threadId);
      const clearNews = hasNews && !needsReload;
      if (viewed && (at > (prevSeen ?? -Infinity) || clearNews)) {
        const nextSeenAt = prevSeen === undefined ? at : Math.max(prevSeen, at);
        const nextSeen = Object.freeze({ ...next.seen, [action.threadId]: nextSeenAt });
        let nextNews = next.news;
        let nextNewsAt = next.newsAt;
        if (clearNews) {
          nextNews = Object.freeze(next.news.filter((id) => id !== action.threadId));
          const copy = { ...next.newsAt };
          delete copy[action.threadId];
          nextNewsAt = Object.freeze(copy);
        }
        next = Object.freeze({ ...next, seen: nextSeen, news: nextNews, newsAt: nextNewsAt });
        effects.push({ type: "MarkSeen", threadId: action.threadId, updatedAt: nextSeenAt });
      }
      // News came while it loaded: load it again.
      if (viewed && needsReload) {
        const reloaded = reloadThread(next, action.threadId);
        next = reloaded.state;
        effects.push(...reloaded.effects);
      }
      return { state: next, effects };
    }
    case "ThreadLoadFailed": {
      const entry = state.threadData[action.threadId];
      if (!tokenMatches(entry, action.token)) return { state, effects: [] };
      return {
        state: Object.freeze({
          ...state,
          threadData: settleLoad(state.threadData, action.threadId, { phase: "Failed", error: String(action.error ?? "failed"), previous: entry.previous ?? null }),
        }),
        effects: [],
      };
    }
    case "ArtifactLoaded":
      if (!tokenMatches(state.artifactData[action.artifactId], action.token)) return { state, effects: [] };
      return {
        state: Object.freeze({ ...state, artifactData: settleLoad(state.artifactData, action.artifactId, { phase: "Loaded", read: action.read }) }),
        effects: [],
      };
    case "ArtifactLoadFailed":
      if (!tokenMatches(state.artifactData[action.artifactId], action.token)) return { state, effects: [] };
      return {
        state: Object.freeze({ ...state, artifactData: settleLoad(state.artifactData, action.artifactId, { phase: "Failed", error: String(action.error ?? "failed") }) }),
        effects: [],
      };
    case "ActionCompleted":
      return {
        state: Object.freeze({ ...state, statusMessage: String(action.message ?? "Done.") }),
        effects: [],
      };
    case "ActionFailed":
      return {
        state: Object.freeze({ ...state, statusMessage: `Error: ${String(action.error ?? "failed")}` }),
        effects: [],
      };
    case "Paste":
      // Only the reply box takes text; a paste anywhere else is not a run of key presses.
      if (state.viewState.view !== "ComposeReply" || typeof action.text !== "string" || !action.text) return { state, effects: [] };
      return { state: appendDraft(state, action.text), effects: [] };
    case "ScrollTo": {
      const scrolledState = withScroll(state, action.offset);
      // The adapter scrolls to the first new message once: that ends the pending jump.
      return { state: action.jumped ? Object.freeze({ ...scrolledState, jump: Object.freeze({ phase: "None" }) }) : scrolledState, effects: [] };
    }
    case "ReloadThread":
      // Load the thread on screen (its view, an attachment, or a reply or snooze opened from it) again.
      if (shownThreadId(state.viewState) !== action.threadId) return { state, effects: [] };
      return reloadThread(state, action.threadId);
    case "Key": {
      const key = String(action.key ?? "");
      switch (state.viewState.view) {
        case "BucketList":
          return reduceBucketListKey(state, key);
        case "ThreadDetail":
          return reduceThreadDetailKey(state, key);
        case "ComposeReply":
          return reduceComposeReplyKey(state, key);
        case "SnoozePicker":
          return reduceSnoozePickerKey(state, key);
        case "AttachmentNumber":
          return reduceAttachmentNumberKey(state, key);
        case "AttachmentDetail":
          return reduceAttachmentDetailKey(state, key);
        default:
          return { state, effects: [] };
      }
    }
    default:
      return { state, effects: [] };
  }
}

function bucketDisplayName(bucket) {
  return bucket === "settled" ? "done" : bucket;
}

function bucketTabLabel(bucket, count, active) {
  const label = bucketDisplayName(bucket);
  const text = bucket === "inbox" ? `inbox (${count} to zero)` : `${label} (${count})`;
  return active ? `[${text}]` : text;
}

const s = (text, color, extra = {}) => ({ text, color, ...extra });

function headerSegs(state, width) {
  const counts = Object.fromEntries(BUCKETS.map((b) => [b, threadsInBucket(state.threads, b).length]));
  const segs = [];
  BUCKETS.forEach((b, i) => {
    if (i > 0) segs.push(s("  "));
    const active = b === state.activeBucket;
    segs.push(s(bucketTabLabel(b, counts[b], active), active ? "accent" : "muted", active ? { bold: true } : {}));
  });
  if (segs.reduce((n, x) => n + textWidth(x.text), 0) <= width) return segs;
  return [s(bucketTabLabel(state.activeBucket, counts[state.activeBucket], true), "accent", { bold: true })];
}

const FOOTER_KEYS = Object.freeze({
  BucketList: [["j/k", "move"], ["Enter", "open"], ["Tab", "bucket"], ["c", "claim"], ["s", "snooze"], ["e", "done"], ["r", "reply"], ["R", "refresh"], ["q", "close"]],
  ThreadDetail: [["j/k", "scroll"], ["c", "claim"], ["s", "snooze"], ["e", "done"], ["r", "reply"], ["R", "refresh"], ["Esc", "back"]],
  ComposeReply: [["Enter", "send"], ["Backspace", "delete"], ["Esc", "cancel"]],
  SnoozePicker: [["j/k", "select"], ["1-4", "pick"], ["Enter", "confirm"], ["Esc", "cancel"]],
  AttachmentNumber: [["Enter", "open"], ["Backspace", "delete"], ["Esc", "cancel"]],
  AttachmentDetail: [["j/k", "scroll"], ["g/G", "top/end"], ["Esc", "back"]],
});

/**
 * The attachment key hint of a thread view: "1 attachment", "1-3 attachments",
 * or null when the loaded thread has none (or is not loaded yet).
 */
function attachmentKeyHint(state, threadId) {
  const count = threadAttachments(state, threadId).length;
  if (count > DIRECT_KEYS) return ["#", "attachment"];
  if (count === 0) return null;
  return count === 1 ? ["1", "attachment"] : [`1-${count}`, "attachments"];
}

/** Key hints that fit the width: later hints drop first, the last one (close or back) stays. */
function footerSegs(state, width) {
  const viewState = state.viewState;
  let pairs = [...(Object.hasOwn(FOOTER_KEYS, viewState.view) ? FOOTER_KEYS[viewState.view] : [["q", "close"]])];
  const hint = viewState.view === "ThreadDetail" ? attachmentKeyHint(state, viewState.threadId) : null;
  if (hint) pairs.splice(1, 0, hint);
  const fits = (list) => list.reduce((n, [k, l], i) => n + (i ? 2 : 0) + textWidth(k) + 1 + textWidth(l), 0) <= width;
  while (pairs.length > 2 && !fits(pairs)) pairs.splice(pairs.length - 2, 1);
  return pairs.flatMap(([k, l], i) => [...(i ? [s("  ")] : []), s(k, "muted"), s(` ${l}`, "dim")]);
}

function findThreadById(threads, threadId) {
  return threads.find((t) => t.id === threadId) ?? null;
}

const PHASE_WORDS = Object.freeze({ waiting_agent: "waiting for an agent", inbox: "in the inbox", working: "working", snoozed: "snoozed", settled: "done" });

function phaseFacts(record, timeZone) {
  const st = record?.state ?? {};
  const facts = [];
  if (st.phase === "working" && st.owner) facts.push(`owner ${flatText(String(st.owner).split("::").pop())}`);
  if (st.phase === "working" && Number.isFinite(st.lease_until)) facts.push(`lease until ${formatClock(st.lease_until * 1000, timeZone)}`);
  // A canonical agent id reads as its peer address: "pi-tui-test::pi-tui@lab" shows as "pi-tui@lab".
  if (st.phase === "waiting_agent") facts.push(`for ${flatText(String(typeof st.target === "string" ? st.target : st.target?.agent ?? "any").split("::").pop())}`);
  if (st.phase === "snoozed" && Number.isFinite(st.wake_at)) facts.push(`wakes ${formatClock(st.wake_at * 1000, timeZone)}`);
  return facts;
}

/** "5m", "3h", "2d" since a Unix time in seconds. */
export function ageText(seconds, nowMs) {
  if (!Number.isFinite(seconds) || seconds <= 0 || !Number.isFinite(nowMs)) return "";
  const minutes = Math.max(0, Math.floor((nowMs / 1000 - seconds) / 60));
  if (minutes < 60) return `${minutes}m`;
  if (minutes < 48 * 60) return `${Math.floor(minutes / 60)}h`;
  return `${Math.floor(minutes / 1440)}d`;
}

function threadRow(state, item, selected, width, now) {
  const fresh = isNewThread(state, item);
  const facts = [];
  if (Number.isSafeInteger(item.message_count) && item.message_count > 0) facts.push(`${item.message_count} msg`);
  if (typeof item.artifact_kind === "string" && item.artifact_kind) facts.push(`with ${flatText(item.artifact_kind)}`);
  const age = ageText(item.updated_at, now);
  if (age) facts.push(age);
  const left = [
    s(selected ? "> " : "  ", selected ? "accent" : undefined),
    s(fresh ? "● " : "  ", "accent"),
    s(flatText(item.slug), selected ? "accent" : "customMessageText", selected ? { bold: true } : {}),
    ...(item?.record?.approval?.pending ? [s(" [approval]", "warning")] : []),
    s(" - ", "dim"),
    s(flatText(item.title), "toolOutput"),
  ];
  return { left, right: facts.length ? [s(facts.join("  "), "dim")] : [] };
}

/** Characters of one message the thread view lays out; postbox_read gives the model the rest. */
export const MAX_MESSAGE_CHARS = 16_000;

/** A body row moved right by two columns. */
function indentRow(row) {
  if (isRawRow(row)) return { raw: `  ${row.raw}` };
  return row.length ? [s("  "), ...row] : row;
}

function messageBlock(m, since, room, timeZone, md = {}, peers = []) {
  const human = m.via === "human";
  // Only a verified human message may read as the owner. An agent shows by the label rule.
  const who = human ? "owner" : peerDisplayName(senderForHandle(m.author_handle, m.author, peers), peers);
  const fresh = since !== null && since !== undefined && Number(m.created_at) > since;
  const head = {
    fresh,
    left: [s(who, "customMessageLabel", { bold: true }), s(human ? " (human)" : " (agent)", "dim"),
      ...(m.kind && !["message", "reply"].includes(m.kind) ? [s(`  ${flatText(m.kind)}`, "muted")] : [])],
    right: [s([fresh ? "new" : "", formatClock(Number(m.created_at) * 1000, timeZone)].filter(Boolean).join("  "), fresh ? "accent" : "dim")],
  };
  const text = capText(sanitizeText(typeof m.body === "string" ? m.body : ""), MAX_MESSAGE_CHARS);
  const body = markdownRows(text, Math.max(1, room - 2), { ...md, color: "toolOutput" }).map(indentRow);
  return [head, ...body];
}

function detailBody(state, thread, room, opts) {
  const lines = [];
  const phase = flatText(thread.record?.state?.phase);
  const phaseWord = Object.hasOwn(PHASE_WORDS, phase) ? PHASE_WORDS[phase] : phase.replace(/_/g, " ");
  lines.push({ left: [s(flatText(thread.title), "customMessageText", { bold: true })], right: [s(phaseWord, "muted")] });
  const approval = thread.record?.approval ?? {};
  lines.push([
    s([flatText(thread.slug), shortId(thread.id), ...phaseFacts(thread.record, opts.timeZone)].join("  "), "dim"),
    ...(approval.pending ? [s("  needs owner approval", "warning")]
      : approval.approved_by ? [s(`  approved by ${flatText(String(approval.approved_by))}`, "dim")] : []),
  ]);
  const entry = state.threadData?.[thread.id];
  const loaded = loadedOf(entry);
  lines.push([]);
  if (!loaded && (entry?.phase === "Loading" || entry?.phase === "LoadingAgain")) lines.push([s("Loading messages…", "dim")]);
  if (entry?.phase === "Failed") lines.push([s(`Could not load messages: ${flatText(entry.error)}`, "warning")]);
  if (!loaded) return lines;
  // Attachments first: they stay in view above a long conversation.
  const atts = loaded.attachments;
  if (loaded.warning) lines.push([s(flatText(loaded.warning), "warning")]);
  if (atts.length) {
    const hint = atts.length > DIRECT_KEYS ? `${atts.length} attachments. Press #, the number, then Enter.`
      : atts.length === 1 ? "1 attachment, press 1 to read" : `${atts.length} attachments, press 1-${atts.length} to read`;
    lines.push([s(hint, "muted")]);
    // One row per attachment when folded; the number replaces the "attached" label.
    attachmentRows(atts, room - 4 - String(atts.length).length + "attached  ".length, opts.lookup, false).forEach((row, i) => {
      lines.push([s(` [${i + 1}] `, "accent"), ...row.slice(1)]);
    });
    lines.push([]);
  }
  if (loaded.messages.length === 0) lines.push([s("No messages yet.", "dim")]);
  const since = state.since?.[thread.id] ?? null;
  const peers = typeof opts.lookup?.peers === "function" ? opts.lookup.peers() : [];
  // One budget for Pi's Markdown component across the thread: a long hostile thread costs a bounded time.
  const md = { host: opts.markdown, paint: opts.paint, budget: createMarkdownBudget() };
  let anchored = false;
  loaded.messages.forEach((m, i) => {
    if (i > 0) lines.push([]);
    const block = messageBlock(m, since, room, opts.timeZone, md, peers);
    if (!anchored && block[0].fresh) {
      anchored = true;
      block[0] = { ...block[0], anchor: "new" };
    }
    lines.push(...block);
  });
  return lines;
}

function attachmentBody(state, view, room, opts) {
  const entry = state.artifactData?.[view.artifactId];
  const att = threadAttachments(state, view.threadId).find((a) => a.id === view.artifactId);
  const title = flatText(entry?.read?.summary?.title ?? att?.title) || shortId(view.artifactId);
  const lines = [{ left: [s(title, "customMessageText", { bold: true })], right: [s(flatText(entry?.read?.summary?.kind ?? att?.kind ?? ""), "muted")] }];
  const url = opts.lookup?.webUrl?.(`/a/${encodeURIComponent(view.artifactId)}`);
  if (url) lines.push([s("link ", "muted"), s(url, "accent", { link: url })]);
  if (!entry || entry.phase === "Loading") return [...lines, [s("Loading attachment…", "dim")]];
  if (entry.phase === "Failed") return [...lines, [s(`Could not read it: ${flatText(entry.error)}`, "warning")]];
  const read = entry.read;
  const home = opts.lookup?.home;
  lines.push([s("saved ", "muted"), s(displayPath(read.savedPath, home), "toolOutput")]);
  const kind = read.summary?.kind;
  const images = read.images ?? [];
  const skipped = read.skipped ?? [];
  // An image line says where its file is, or why it was not loaded. Matched by place: titles and sources repeat.
  const imageNote = (index) => {
    const img = images.find((x) => x.item === index);
    if (img) return [s(`    saved ${displayPath(img.path, home)}`, "dim")];
    const sk = skipped.find((x) => x.item === index);
    return sk ? [s(`    not loaded: ${flatText(sk.reason)}`, "dim")] : null;
  };
  lines.push([]);
  if (kind === "gallery") {
    for (const [index, item] of (read.summary.items ?? []).entries()) {
      const title = flatText(item.title) || flatText(item.id);
      const size = Number.isFinite(item.width) && Number.isFinite(item.height) ? `  ${item.width}×${item.height}` : "";
      lines.push([s("· ", "dim"), s(title, "toolOutput"), s(size, "dim"), s(`  ${shortSrc(item.src)}`, "mdLinkUrl")]);
      const note = imageNote(index);
      if (note) lines.push(note);
    }
  } else {
    if (kind === "markdown") lines.push(...markdownRows(capText(sanitizeText(read.text)), room, { host: opts.markdown, paint: opts.paint, budget: createMarkdownBudget(), color: "toolOutput" }));
    else if (kind === "form") lines.push(...formFieldRows(read.text));
    else lines.push(...capText(sanitizeText(read.text)).split("\n").map((l) => [s(l, "toolOutput")]));
    for (const img of images) lines.push([s("image ", "muted"), s(flatText(img.title), "customMessageText"), s(`  ${displayPath(img.path, home)}`, "dim")]);
    for (const sk of skipped) lines.push([s("not loaded ", "muted"), s(flatText(sk.title), "customMessageText"), s(`  ${flatText(sk.reason)}`, "dim")]);
  }
  if (read.answersError) lines.push([], [s(`Could not read the answers: ${flatText(read.answersError)}`, "warning")]);
  const answers = Array.isArray(read.answers?.answers) ? read.answers.answers.filter(isRecord) : [];
  if (answers.length) {
    const last = answers[answers.length - 1];
    lines.push([], [s(`latest answer (${last.via === "human" ? "owner" : "agent"})`, "muted")]);
    const entries = Object.entries(isRecord(last.answers) ? last.answers : {});
    for (const [k, v] of entries.slice(0, 100)) {
      lines.push([s(padText(flatText(k), 16), "muted"), s(`  ${capText(flatText(typeof v === "string" ? v : JSON.stringify(v) ?? "null"), 2_000)}`, "toolOutput")]);
    }
    if (entries.length > 100) lines.push([s(`… ${entries.length - 100} more answers`, "dim")]);
  }
  return lines;
}

/** A form's questions from its saved JSON; the raw text when it is not a form payload. */
function formFieldRows(text) {
  let payload = null;
  try {
    payload = JSON.parse(text);
  } catch {
    payload = null; // Not JSON: show the text as it is.
  }
  const fields = Array.isArray(payload?.fields) ? payload.fields : null;
  if (!fields) return capText(sanitizeText(text)).split("\n").map((l) => [s(l, "toolOutput")]);
  const rows = [];
  if (typeof payload.description === "string" && payload.description) rows.push([s(flatText(payload.description), "toolOutput")], []);
  rows.push([s(`${fields.length} question${fields.length === 1 ? "" : "s"}`, "muted")]);
  for (const f of fields.slice(0, 50)) {
    rows.push([s("· ", "dim"), s(flatText(f?.label) || flatText(f?.id) || "question", "toolOutput"), s(f?.type ? `  ${flatText(f.type)}` : "", "dim")]);
  }
  return rows;
}

function paintRow(row, width, paint) {
  // A row from Pi's Markdown component is painted and fits the width already.
  if (isRawRow(row)) return row.raw;
  if (Array.isArray(row)) return renderSegs(row, width, paint);
  return renderSplit(row.left, row.right, width, paint);
}

function chromeOf(state, safeHeight) {
  const hasDivider = safeHeight >= 4;
  const hasStatus = Boolean(state.statusMessage) && safeHeight >= 5;
  const chromeRows = 1 + (hasDivider ? 1 : 0) + (hasStatus ? 1 : 0) + (safeHeight >= 2 ? 1 : 0);
  return { hasDivider, hasStatus, bodyHeight: Math.max(0, safeHeight - chromeRows) };
}

const rowWidth = (segs) => segs.reduce((n, x) => n + textWidth(x.text), 0);

/**
 * The last layout. State parts are frozen and replaced on change, so the same
 * objects mean the same rows: scrolling and the second call in a frame (scroll
 * bounds, then the render) do not lay a long thread out again.
 */
let lastLayout = null;
/** One object for "no lookup", so the layout key stays the same between calls. */
const NO_LOOKUP = Object.freeze({ webUrl: () => null });
const PLAIN_PAINT = createPaint(undefined, { noColor: true });
function layoutKey(state, width, opts) {
  const view = state.viewState;
  // Rows from Pi's Markdown component are painted: with that host, the paint is part of the layout.
  const painted = opts.markdown ? (opts.paint?.noColor ? "plain" : opts.paint) : null;
  return [view.view, view.threadId, view.artifactId, width, opts.timeZone, opts.lookup, opts.lookup?.version,
    state.threads, state.threadData, state.artifactData, state.since, opts.markdown ?? null, painted];
}

/** All rows of a thread or attachment view, each one screen line, and the row of the first new message. */
function scrollRows(state, width, opts) {
  const key = layoutKey(state, width, opts);
  if (lastLayout && lastLayout.key.length === key.length && lastLayout.key.every((v, i) => v === key[i])) return lastLayout.value;
  const value = layoutRows(state, width, opts);
  lastLayout = { key, value };
  return value;
}

function layoutRows(state, width, opts) {
  const view = state.viewState;
  const thread = findThreadById(state.threads, view.threadId);
  let all;
  if (!thread) all = [[s("Thread not found.", "warning")]];
  else if (view.view === "ThreadDetail") all = detailBody(state, thread, width, opts);
  else all = attachmentBody(state, view, width, opts);
  // Wrap only rows that are too wide: wrapping joins runs of spaces.
  const rows = all.flatMap((row) => (Array.isArray(row) && rowWidth(row) > width && row.every((x) => !x.link) ? wrapSegs(row, width) : [row]));
  const firstNew = rows.findIndex((row) => row?.anchor === "new");
  return { rows, firstNew: firstNew < 0 ? null : firstNew };
}

/**
 * How far a thread or attachment view scrolls at this size, and the row of its
 * first new message. Null for the other views.
 */
export function scrollInfo(state, width, height, opts = {}) {
  const view = state.viewState;
  if (view.view !== "ThreadDetail" && view.view !== "AttachmentDetail") return null;
  const safeWidth = Math.max(1, Math.floor(width));
  const { bodyHeight } = chromeOf(state, Math.max(1, Math.floor(height)));
  const { rows, firstNew } = scrollRows(state, safeWidth, { timeZone: opts.timeZone, lookup: opts.lookup ?? NO_LOOKUP,
    markdown: opts.markdown ?? null, paint: opts.paint ?? PLAIN_PAINT });
  return { max: Math.max(0, rows.length - bodyHeight), firstNew, bodyHeight };
}

/**
 * Pure deterministic renderer for the `/inbox` GTD TUI.
 * Guarantees `lines.length <= height` and every line fits `width` columns.
 *
 * @param {object} state
 * @param {number} width
 * @param {number} height
 * @param {{ paint?: ReturnType<typeof createPaint>, now?: number, timeZone?: string, fill?: boolean, lookup?: { webUrl?: (p: string) => string | null, home?: string } }} [opts]
 * @returns {string[]}
 */
export function renderInboxTui(state, width, height, opts = {}) {
  const safeWidth = Math.max(1, Math.floor(width));
  const safeHeight = Math.max(1, Math.floor(height));
  const paint = opts.paint ?? PLAIN_PAINT;
  const now = opts.now ?? Date.now();
  const lookup = opts.lookup ?? NO_LOOKUP;

  const { hasDivider, hasStatus, bodyHeight } = chromeOf(state, safeHeight);

  /** @type {Array<object>} */
  let body = [];
  const view = state.viewState;
  if (view.view === "BucketList") {
    const items = threadsInBucket(state.threads, state.activeBucket);
    if (items.length === 0) {
      body.push([s(state.activeBucket === "inbox" ? "Inbox is clear (0 to zero)." : `No threads in ${bucketDisplayName(state.activeBucket)}.`, "muted")]);
    } else if (bodyHeight > 0) {
      const idx = clampIndex(state.selectedIndex, items.length);
      const start = Math.max(0, Math.min(idx - Math.floor(bodyHeight / 2), items.length - bodyHeight));
      body = items.slice(start, start + bodyHeight).map((item, i) => threadRow(state, item, start + i === idx, safeWidth, now));
    }
  } else if (view.view === "ThreadDetail" || view.view === "AttachmentDetail") {
    const { rows } = scrollRows(state, safeWidth, { timeZone: opts.timeZone, lookup, markdown: opts.markdown ?? null, paint });
    const offset = Math.min(Math.max(0, view.scrollOffset), Math.max(0, rows.length - bodyHeight));
    body = rows.slice(offset, offset + bodyHeight);
  } else if (view.view === "AttachmentNumber") {
    body.push([s(`Attachment (1-${view.choices.length}): `, "muted"), s(`${view.digits}_`, "accent")]);
  } else if (view.view === "ComposeReply") {
    const thread = findThreadById(state.threads, view.threadId);
    body.push([s(`Reply to ${thread ? flatText(thread.slug) : shortId(view.threadId)}:`, "muted")]);
    body.push([s("> ", "accent"), s(`${view.draft}_`, "customMessageText")]);
  } else if (view.view === "SnoozePicker") {
    const thread = findThreadById(state.threads, view.threadId);
    body.push([s(`Snooze ${thread ? flatText(thread.slug) : shortId(view.threadId)} for:`, "muted")]);
    for (let i = 0; i < SNOOZE_PRESETS.length; i += 1) {
      const sel = i === view.selectedPresetIndex;
      body.push([s(sel ? "> " : "  ", "accent"), s(`${i + 1}. ${SNOOZE_PRESETS[i].label}`, sel ? "accent" : "toolOutput")]);
    }
  }

  const lines = [renderSegs(headerSegs(state, safeWidth), safeWidth, paint)];
  if (hasDivider) lines.push(paint.fg("border", "─".repeat(safeWidth)));
  for (const row of body.slice(0, bodyHeight)) lines.push(paintRow(row, safeWidth, paint));
  // fill: blank rows keep the frame one height in every view, with the keys at the bottom.
  if (opts.fill) for (let i = Math.min(body.length, bodyHeight); i < bodyHeight; i += 1) lines.push("");
  if (hasStatus) lines.push(renderSegs([s(flatText(state.statusMessage), "warning")], safeWidth, paint));
  if (safeHeight >= 2) lines.push(renderSegs(footerSegs(state, safeWidth), safeWidth, paint));
  return lines.slice(0, safeHeight);
}

/**
 * Convert raw terminal key input into normalized TUI keys.
 * @param {string} data
 */
export function normalizeTerminalKey(data) {
  if (data === "\r" || data === "\n") return "Enter";
  if (data === "\t") return "Tab";
  if (data === "\x1b[Z") return "ShiftTab";
  if (data === "\x1b") return "Escape";
  if (data === "\x1b[A") return "ArrowUp";
  if (data === "\x1b[B") return "ArrowDown";
  if (data === "\x1b[5~") return "PageUp";
  if (data === "\x1b[6~") return "PageDown";
  if (data === "\x7f" || data === "\b") return "Backspace";
  return data;
}

/** The overlay's box: a rule with a title on top, side bars, a rule below. Lines fill the width so the transcript never shows through. */
export function frameLines(inner, width, paint, title = "Postbox") {
  // Too narrow for a frame with a column inside: blank rows, never wider than the width.
  if (!(width >= 5)) return inner.map(() => " ".repeat(Math.max(0, Math.floor(width) || 0)));
  const w = Math.floor(width);
  const innerWidth = w - 4;
  const label = ` ${title} `;
  const top = paint.fg("border", "╭─") + paint.fg("accent", label.slice(0, Math.max(0, w - 4))) + paint.fg("border", `${"─".repeat(Math.max(0, w - 3 - Math.min(label.length, w - 4)))}╮`);
  const side = paint.fg("border", "│");
  const rows = inner.map((line) => {
    const pad = Math.max(0, innerWidth - visibleOf(line));
    return `${side} ${line}${" ".repeat(pad)} ${side}`;
  });
  return [top, ...rows, paint.fg("border", `╰${"─".repeat(w - 2)}╯`)];
}

function visibleOf(line) {
  return textWidth(String(line).replace(/\x1b\[[0-9;]*m|\x1b\]8;;[^\x1b]*\x1b\\/g, ""));
}

/**
 * What `/inbox` remembers for one Pi session: when it last opened each thread
 * (`seen`), which threads sent this session events (`news`), and the open
 * overlays that want to hear about new events. Both maps are bounded.
 *
 * @param {{ limit?: number, onError?: (err: Error) => void }} [opts]
 */
/**
 * When an event happened, in Unix seconds: the hub's `at` field, else the
 * time in its message id (the hub makes ids with UUIDv7). Undefined when the
 * event has neither.
 * @param {unknown} ev
 */
export function eventSeconds(ev) {
  const at = ev && typeof ev === "object" ? /** @type {any} */ (ev).at : undefined;
  if (Number.isSafeInteger(at) && at > 0) return at;
  const id = ev && typeof ev === "object" ? /** @type {any} */ (ev).message_id : undefined;
  if (typeof id !== "string" || !/^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(id)) return undefined;
  const ms = Number.parseInt(id.replace(/-/g, "").slice(0, 12), 16);
  return Number.isSafeInteger(ms) && ms > 0 ? Math.floor(ms / 1000) : undefined;
}

export function createInboxFeed(opts = {}) {
  const limit = Number.isSafeInteger(opts.limit) && opts.limit > 0 ? opts.limit : 500;
  const seen = new Map();
  const news = new Set();
  /** threadId -> Unix seconds of its first event since it was last opened */
  const newsAt = new Map();
  const now = typeof opts.now === "function" ? opts.now : Date.now;
  const listeners = new Set();
  /** Event numbers already told: the watcher can report one event as a wake and as a reply. */
  const told = new Set();
  const trim = (c) => {
    while (c.size > limit) c.delete(c.keys().next().value);
  };
  return {
    seen,
    news,
    newsAt,
    /** A Postbox event arrived for this thread; `at` is when it happened (Unix seconds), if the event says. */
    notify(threadId, seq, at) {
      if (typeof threadId !== "string" || !threadId) return;
      if (Number.isSafeInteger(seq)) {
        if (told.has(seq)) return;
        told.add(seq);
        if (told.size > 256) told.delete(told.values().next().value);
      }
      news.delete(threadId);
      news.add(threadId);
      trim(news);
      // The earliest news time counts. A replayed event arrives late; its own time is used when it has one.
      const when = Number.isFinite(at) ? at : Math.floor(now() / 1000);
      if (!newsAt.has(threadId) || when < newsAt.get(threadId)) newsAt.set(threadId, when);
      trim(newsAt);
      for (const fn of [...listeners]) {
        try {
          fn(threadId);
        } catch (err) {
          opts.onError?.(err instanceof Error ? err : new Error(String(err)));
        }
      }
    },
    /** The owner opened this thread when it was at `updatedAt`. */
    markSeen(threadId, updatedAt) {
      if (typeof threadId !== "string" || !Number.isFinite(updatedAt)) return;
      seen.delete(threadId);
      seen.set(threadId, updatedAt);
      trim(seen);
      news.delete(threadId);
      newsAt.delete(threadId);
    },
    /** @param {(threadId: string) => void} fn */
    onEvent(fn) {
      listeners.add(fn);
      return () => listeners.delete(fn);
    },
  };
}

/**
 * Open the `/inbox` GTD overlay inside Pi's TUI (`ctx.ui.custom`), with plain
 * text fallback when running without an interactive TUI.
 *
 * @param {{ custom?: Function, notify?: Function } | undefined} ui
 * @param {import("./client.d.ts").PostboxClient} client
 * @param {{ height?: number, directory?: any, feed?: ReturnType<typeof createInboxFeed>, seen?: Map<string, number>, news?: Set<string>, attachmentsDir?: string, onEvent?: (listener: (threadId: string) => void) => () => void }} [options]
 */
export async function openInboxOverlay(ui, client, options = {}) {
  let initialThreads = [];
  let loadError = null;
  try {
    initialThreads = await client.listThreads();
  } catch (err) {
    loadError = err instanceof Error ? err.message : String(err);
  }

  const feed = options.feed ?? null;
  const seenMap = feed?.seen ?? (options.seen instanceof Map ? options.seen : null);
  const newsSet = feed?.news ?? (options.news instanceof Set ? options.news : null);
  const onEvent = feed ? feed.onEvent : options.onEvent;
  const markSeen = feed
    ? (id, at) => feed.markSeen(id, at)
    : (id, at) => {
      seenMap?.set(id, at);
      newsSet?.delete(id);
    };
  let state = createInboxTuiState(initialThreads, {
    seen: seenMap ? Object.fromEntries(seenMap) : {},
    news: newsSet ? [...newsSet] : [],
    newsAt: feed?.newsAt instanceof Map ? Object.fromEntries(feed.newsAt) : {},
  });
  if (loadError) {
    state = reduceInboxTui(state, { type: "ActionFailed", error: loadError }).state;
  }

  if (!ui || typeof ui.custom !== "function") {
    const text = renderInboxTui(state, 80, options.height ?? 18).join("\n");
    ui?.notify?.(text, loadError ? "warning" : "info");
    return state;
  }

  let stopEvents = null;
  await ui.custom(
    (tui, theme, _keybindings, done) => {
      const paint = createPaint(theme);
      let closed = false;
      const dispatch = (action) => {
        if (closed) return;
        const next = reduceInboxTui(state, action);
        state = next.state;
        for (const effect of next.effects) void runEffect(effect);
        if (!closed) tui?.requestRender?.();
      };
      const runEffect = async (effect) => {
        if (closed) return;
        try {
          if (effect.type === "Close") {
            closed = true;
            stopEvents?.();
            done(undefined);
            return;
          }
          if (effect.type === "MarkSeen") {
            markSeen(effect.threadId, effect.updatedAt);
            return;
          }
          if (effect.type === "LoadThreads") {
            try {
              const threads = await client.listThreads();
              if (closed) return;
              dispatch({ type: "ThreadsLoaded", token: effect.token, threads });
            } catch (err) {
              if (closed) return;
              dispatch({ type: "ThreadsLoadFailed", token: effect.token, error: errorText(err) });
            }
            return;
          }
          if (effect.type === "LoadThread") {
            try {
              if (typeof client.listMessages !== "function") throw new Error("this Postbox client cannot list messages");
              const [messages, artifacts] = await Promise.all([
                client.listMessages(effect.threadId),
                typeof client.listThreadArtifacts === "function" ? client.listThreadArtifacts(effect.threadId) : Promise.resolve([]),
              ]);
              if (closed) return;
              // Large threads use list metadata until the reader opens an attachment.
              const detailed = artifacts.length <= DIRECT_KEYS && typeof client.getArtifact === "function"
                ? await Promise.allSettled(artifacts.map(a => client.getArtifact(a.id))) : [];
              if (closed) return;
              const failures = detailed.filter((d) => d.status === "rejected");
              const attachments = artifacts.map((a, i) => attachmentSummary(detailed[i]?.status === "fulfilled" ? detailed[i].value : a)).filter(Boolean);
              const warning = failures.length
                ? `Could not read the details of ${failures.length} attachment${failures.length === 1 ? "" : "s"}: ${errorText(failures[0].reason)}`
                : null;
              dispatch({ type: "ThreadLoaded", threadId: effect.threadId, token: effect.token, messages, attachments, warning });
            } catch (err) {
              if (closed) return;
              dispatch({ type: "ThreadLoadFailed", threadId: effect.threadId, token: effect.token, error: errorText(err) });
            }
            return;
          }
          if (effect.type === "LoadArtifact") {
            try {
              const read = await readArtifact(client, effect.artifactId, { dir: options.attachmentsDir ?? attachmentsDir() });
              if (closed) return;
              options.directory?.setSaved?.(read.summary.id, read.savedPath);
              const { images, ...rest } = read;
              dispatch({ type: "ArtifactLoaded", artifactId: effect.artifactId, token: effect.token,
                read: { ...rest, images: images.map(({ item, title, src: from, path, mimeType }) => ({ item, title, src: from, path, mimeType })) } });
            } catch (err) {
              if (closed) return;
              dispatch({ type: "ArtifactLoadFailed", artifactId: effect.artifactId, token: effect.token, error: errorText(err) });
            }
            return;
          }
          // After a change the list loads again; news on the open thread then loads it (see ThreadsLoaded).
          if (effect.type === "ClaimThread") {
            await client.sendCommand(effect.threadId, { action: "claim" });
            if (closed) return;
            dispatch({ type: "ActionCompleted", message: "Thread claimed." });
            dispatch({ type: "RefreshList" });
          } else if (effect.type === "SettleThread") {
            await client.sendCommand(effect.threadId, { action: "settle" });
            if (closed) return;
            dispatch({ type: "ActionCompleted", message: "Thread marked done." });
            dispatch({ type: "RefreshList" });
          } else if (effect.type === "SnoozeThread") {
            const wakeAt = Math.floor(Date.now() / 1000) + effect.durationSeconds;
            await client.sendCommand(effect.threadId, { action: "snooze", wake_at: wakeAt });
            if (closed) return;
            dispatch({ type: "ActionCompleted", message: "Thread snoozed." });
            dispatch({ type: "RefreshList" });
          } else if (effect.type === "SubmitReply") {
            await client.postMessage(effect.threadId, { kind: "message", body: effect.body });
            if (closed) return;
            dispatch({ type: "ActionCompleted", message: "Reply posted." });
            dispatch({ type: "RefreshList" });
            // updated_at has whole seconds: a reply in the same second as the last change would not show from the list alone.
            dispatch({ type: "ReloadThread", threadId: effect.threadId });
          }
        } catch (err) {
          if (closed) return;
          dispatch({
            type: "ActionFailed",
            error: err instanceof Error ? err.message : String(err),
          });
          return;
        }
        if (!closed) tui?.requestRender?.();
      };

      // A Postbox event marks its thread as news, refreshes the list, and reloads the thread if it is on screen.
      // Not every event changes updated_at (an answer, a new attachment), so the list alone is not enough.
      stopEvents = onEvent?.((threadId) => {
        if (closed) return;
        if (typeof threadId === "string" && threadId) dispatch({ type: "News", threadId, at: feed?.newsAt?.get(threadId) });
        dispatch({ type: "RefreshList" });
        if (typeof threadId === "string" && threadId) dispatch({ type: "ReloadThread", threadId });
      }) ?? null;

      return {
        render(width) {
          const rows = options.height ?? (tui?.terminal?.rows ? Math.min(40, Math.max(8, Math.floor(tui.terminal.rows * 0.8))) : 18);
          const innerWidth = Math.max(1, width - 4);
          const innerHeight = Math.max(1, rows - 2);
          const renderOpts = { paint, lookup: options.directory, fill: true, markdown: options.markdown ?? null };
          const info = scrollInfo(state, innerWidth, innerHeight, renderOpts);
          if (info) {
            const view = state.viewState;
            let target = view.scrollOffset;
            const jump = state.jump.phase === "Pending" && view.view === "ThreadDetail" && view.threadId === state.jump.threadId;
            if (jump && info.firstNew !== null && info.firstNew >= info.bodyHeight) target = info.firstNew - 1;
            target = Math.min(target, info.max);
            if (target !== view.scrollOffset || jump) state = reduceInboxTui(state, { type: "ScrollTo", offset: target, jumped: jump }).state;
          }
          return frameLines(renderInboxTui(state, innerWidth, innerHeight, renderOpts), width, paint, "Postbox inbox");
        },
        handleInput(data) {
          const pasted = pasteText(data);
          dispatch(pasted === null ? { type: "Key", key: normalizeTerminalKey(data) } : { type: "Paste", text: pasted });
        },
        invalidate() {},
        dispose() {
          closed = true;
          stopEvents?.();
        },
      };
    },
    { overlay: true, overlayOptions: { width: "90%", minWidth: 40, maxHeight: "85%", anchor: "center" } },
  );

  return state;
}

function errorText(err) {
  return err instanceof Error ? err.message : String(err);
}
