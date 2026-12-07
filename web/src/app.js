// Postbox Web PWA application bootstrap, split-pane workspace, and reactive view renderer.

import {
  createApiClient,
  hunkStateFromAction,
  loadStoredToken,
  normalizeArtifact,
  saveStoredToken,
} from "./api.js";
import { createCalmController } from "./calm.js";
import { createPaletteController } from "./palette.js";
import {
  formatMessageBody,
  renderDashboardArtifact,
  renderDiffArtifact,
  renderFormArtifact,
  renderGalleryArtifact,
  renderMarkdownArtifact,
} from "./renderers.js";
import {
  BUCKETS,
  DEFAULT_LIST_WIDTH,
  MAX_LIST_WIDTH,
  MIN_LIST_WIDTH,
  THEMES,
  activeThreadOf,
  bucketCounts,
  clampListWidth,
  createInitialState,
  mapKeyToAction,
  reduce,
  syncDisplayOf,
  visibleThreads,
} from "./state.js";
import { createKeyGuard, guardScrollTaps } from "./tap-guard.js";

const THEME_STORAGE_KEY = "postbox_theme";
const LIST_WIDTH_STORAGE_KEY = "postbox_list_width";
const WIDE_BREAKPOINT = 1024;
const RESIZE_KEY_STEP = 24;

const BUCKET_LABELS = {
  inbox: "Inbox",
  working: "Working",
  snoozed: "Snoozed",
  settled: "Settled",
  trash: "Trash",
};

const COMMAND_NOTICE_LABELS = {
  snooze: "Snoozed thread.",
  settle: "Settled thread.",
};

function readStoredTheme() {
  try {
    const val = window.localStorage.getItem(THEME_STORAGE_KEY);
    return THEMES.includes(val) ? val : "system";
  } catch {
    return "system";
  }
}

function writeStoredTheme(theme) {
  try {
    window.localStorage.setItem(THEME_STORAGE_KEY, theme);
  } catch {
    // Ignore storage errors.
  }
}

function readStoredListWidth() {
  try {
    const raw = window.localStorage.getItem(LIST_WIDTH_STORAGE_KEY);
    return raw ? clampListWidth(Number(raw)) : DEFAULT_LIST_WIDTH;
  } catch {
    return DEFAULT_LIST_WIDTH;
  }
}

function writeStoredListWidth(width) {
  try {
    window.localStorage.setItem(LIST_WIDTH_STORAGE_KEY, String(clampListWidth(width)));
  } catch {
    // Ignore storage errors.
  }
}

function isWideViewport() {
  return window.innerWidth >= WIDE_BREAKPOINT;
}

function formatAge(epochSecs) {
  if (!epochSecs) return "";
  const delta = Math.max(0, Math.floor(Date.now() / 1000) - epochSecs);
  if (delta < 60) return "now";
  if (delta < 3600) return `${Math.floor(delta / 60)}m`;
  if (delta < 86400) return `${Math.floor(delta / 3600)}h`;
  return `${Math.floor(delta / 86400)}d`;
}

function formatPurgeCountdown(purgeAt) {
  if (!purgeAt) return "30 days until purge";
  const secsLeft = Math.max(0, purgeAt - Math.floor(Date.now() / 1000));
  if (secsLeft === 0) return "Purges soon";
  const days = Math.max(1, Math.ceil(secsLeft / 86400));
  return days === 1 ? "1 day until purge" : `${days} days until purge`;
}

function formatBytes(bytes) {
  const n = Number(bytes);
  if (!Number.isFinite(n) || n < 0) return "Unknown";
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / (1024 * 1024)).toFixed(1)} MB`;
}

function formatUptime(secs) {
  const n = Number(secs);
  if (!Number.isFinite(n) || n < 0) return "Unknown";
  if (n < 60) return `${Math.floor(n)}s`;
  if (n < 3600) return `${Math.floor(n / 60)}m`;
  const hrs = Math.floor(n / 3600);
  const mins = Math.floor((n % 3600) / 60);
  return `${hrs}h ${mins}m`;
}

function isEditableElement(target) {
  if (!target || !(target instanceof HTMLElement)) return false;
  const tag = target.tagName;
  return tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT" || target.isContentEditable;
}

function el(tag, cls, text) {
  const node = document.createElement(tag);
  if (cls) node.className = cls;
  if (text != null) node.textContent = text;
  return node;
}

function makeCheckSvg() {
  const ns = "http://www.w3.org/2000/svg";
  const svg = document.createElementNS(ns, "svg");
  svg.setAttribute("width", "12");
  svg.setAttribute("height", "12");
  svg.setAttribute("viewBox", "0 0 16 16");
  svg.setAttribute("aria-hidden", "true");
  const path = document.createElementNS(ns, "path");
  path.setAttribute("d", "M3.2 8.2L6.5 11.5L13 4.8");
  path.setAttribute("fill", "none");
  path.setAttribute("stroke", "currentColor");
  path.setAttribute("stroke-width", "2.2");
  path.setAttribute("stroke-linecap", "round");
  path.setAttribute("stroke-linejoin", "round");
  svg.append(path);
  return svg;
}

const params = new URLSearchParams(window.location.search);
const demoMode = params.get("demo") === "1";
const darkMedia = window.matchMedia("(prefers-color-scheme: dark)");

const api = createApiClient({ demoMode });
const keyGuard = createKeyGuard();

let state = createInitialState({
  theme: readStoredTheme(),
  listWidth: readStoredListWidth(),
  demoMode,
});

const artifactLoadsInFlight = new Set();
const messagesLoadedFor = new Set();
let pendingDeepLink = parseDeepLink();
let unsubscribeEvents = null;

function parseDeepLink() {
  const qs = new URLSearchParams(window.location.search);
  const qArt = (qs.get("artifact") || "").trim();
  if (qArt) return { kind: "artifact", id: qArt };
  const hash = (window.location.hash || "").trim();
  const mThread = hash.match(/^#\/?thread\/([A-Za-z0-9_-]{1,128})$/);
  if (mThread) return { kind: "thread", id: mThread[1] };
  const mArt = hash.match(/^#\/?artifact\/([A-Za-z0-9_-]{1,128})$/);
  if (mArt) return { kind: "artifact", id: mArt[1] };
  return null;
}

async function applyPendingDeepLink() {
  if (!pendingDeepLink || state.sync.tag === "AuthRequired") return;
  const target = pendingDeepLink;
  let thread = null;
  if (target.kind === "thread") {
    thread =
      state.threads.find((t) => t.id === target.id) ||
      state.trashedThreads.find((t) => t.id === target.id) ||
      null;
  } else if (target.kind === "artifact") {
    thread =
      state.threads.find((t) => t.artifact_id === target.id || t.artifact?.id === target.id) ||
      state.trashedThreads.find((t) => t.artifact_id === target.id || t.artifact?.id === target.id) ||
      null;
    if (!thread && !demoMode) {
      const raw = await api.getArtifact(target.id).catch(() => null);
      const tid = raw?.artifact?.thread_id ?? raw?.thread_id ?? null;
      if (tid) {
        thread =
          state.threads.find((t) => t.id === tid) ||
          state.trashedThreads.find((t) => t.id === tid) ||
          null;
      }
    }
  }
  if (!thread) return;
  pendingDeepLink = null;
  const bucket =
    thread.trashed_at != null
      ? "trash"
      : thread.record?.state?.phase === "working" || thread.record?.state?.phase === "waiting_agent"
        ? "working"
        : thread.record?.state?.phase || "inbox";
  dispatch({ type: "NAVIGATE_BUCKET", bucket });
  if (isWideViewport()) {
    dispatch({ type: "SELECT_THREAD", id: thread.id });
  } else {
    dispatch({ type: "OPEN_THREAD", id: thread.id });
  }
}
let pendingPurgeId = null;
let mintedSecret = null;
let lastDetailSig = null;

let adminState = {
  tag: "Idle",
  devices: [],
  devicesUnsupported: false,
  devicesError: null,
  tokens: [],
  tokensError: null,
  status: null,
  statusUnsupported: false,
};

const dom = {
  sidebar: document.getElementById("sidebar"),
  sidebarFoot: document.getElementById("sidebar-foot"),
  backdrop: document.getElementById("drawer-backdrop"),
  menuBtn: document.getElementById("menu-btn"),
  drawerCloseBtn: document.getElementById("drawer-close-btn"),
  navList: document.getElementById("bucket-nav"),
  searchNavBtn: document.getElementById("nav-search-btn"),
  settingsNavBtn: document.getElementById("nav-settings-btn"),
  headerPaletteBtn: document.getElementById("header-palette-btn"),
  headerSearchBtn: document.getElementById("header-search-btn"),
  syncBadge: document.getElementById("sync-status"),
  pageTitle: document.getElementById("page-title"),
  toZeroCounter: document.getElementById("to-zero-counter"),
  noticeBar: document.getElementById("notice-bar"),
  workspacePane: document.getElementById("workspace-pane"),
  listPane: document.getElementById("list-pane"),
  bulkBar: document.getElementById("bulk-bar"),
  listContent: document.getElementById("list-content"),
  paneResizer: document.getElementById("pane-resizer"),
  detailPane: document.getElementById("detail-pane"),
  mainContent: document.getElementById("main-content"),
  calmMount: document.getElementById("calm-mount"),
  paletteBackdrop: document.getElementById("command-palette"),
  paletteInput: document.getElementById("palette-input"),
  paletteList: document.getElementById("palette-list"),
  paletteCloseBtn: document.getElementById("palette-close-btn"),
};

function isDarkActive() {
  return state.theme === "dark" || (state.theme === "system" && darkMedia.matches);
}

function applyThemeAttribute() {
  document.documentElement.dataset.theme = state.theme;
  const metaTheme = document.querySelector('meta[name="theme-color"]');
  if (metaTheme) {
    metaTheme.setAttribute("content", isDarkActive() ? "#1a1a1d" : "#ffffff");
  }
}

function applyListWidthStyle() {
  dom.workspacePane.style.setProperty("--list-w", `${state.listWidth}px`);
  dom.paneResizer.setAttribute("aria-valuenow", String(state.listWidth));
}

const calm = createCalmController({
  dispatch: (action) => dispatch(action),
  isDark: isDarkActive,
  paintingBaseUrl: "/paintings",
});

function buildPaletteCommands() {
  const cmds = [];
  for (const bucket of BUCKETS) {
    cmds.push({
      id: `bucket-${bucket}`,
      group: "Queues",
      title: BUCKET_LABELS[bucket],
      subtitle: `Open ${BUCKET_LABELS[bucket]} queue`,
      keywords: `bucket queue ${bucket}`,
      run: () => dispatch({ type: "NAVIGATE_BUCKET", bucket }),
    });
  }

  const active = activeThreadOf(state);
  if (active && active.trashed_at == null) {
    cmds.push(
      {
        id: "act-snooze",
        group: "Actions",
        title: "Snooze",
        subtitle: active.title,
        shortcut: "s",
        keywords: "later defer",
        run: () => void runThreadCommand(active.id, "snooze"),
      },
      {
        id: "act-settle",
        group: "Actions",
        title: "Settle",
        subtitle: active.title,
        shortcut: "e",
        keywords: "done archive finish",
        run: () => void runThreadCommand(active.id, "settle"),
      },
      {
        id: "act-trash",
        group: "Actions",
        title: "Move to Trash",
        subtitle: active.title,
        shortcut: "Del",
        keywords: "delete remove discard",
        run: () => void runTrashThreads([active.id]),
      },
    );
  }

  cmds.push(
    {
      id: "act-painting",
      group: "Actions",
      title: "New painting",
      subtitle: "Show another watercolor at Inbox Zero",
      keywords: "calm art watercolor refresh",
      run: () => {
        if (state.calm.tag !== "Hidden") {
          calm.nextPainting();
        } else {
          dispatch({ type: "NAVIGATE_BUCKET", bucket: "inbox" });
          calm.nextPainting();
        }
      },
    },
    {
      id: "act-search",
      group: "Actions",
      title: "Search",
      subtitle: "Search threads and artifacts",
      shortcut: "/",
      keywords: "find query",
      run: () => dispatch({ type: "OPEN_SEARCH", query: "" }),
    },
    {
      id: "act-settings",
      group: "Actions",
      title: "Settings",
      subtitle: "Theme, devices, tokens, and server status",
      keywords: "preferences admin tokens devices",
      run: () => dispatch({ type: "OPEN_SETTINGS" }),
    },
  );

  for (const t of THEMES) {
    const label = t.charAt(0).toUpperCase() + t.slice(1);
    cmds.push({
      id: `theme-${t}`,
      group: "Appearance",
      title: `Theme: ${label}`,
      subtitle: state.theme === t ? "Active" : `Switch to ${label} theme`,
      keywords: `theme color dark light system ${t}`,
      run: () => dispatch({ type: "SET_THEME", theme: t }),
    });
  }
  return cmds;
}

const palette = createPaletteController({
  backdropEl: dom.paletteBackdrop,
  inputEl: dom.paletteInput,
  listEl: dom.paletteList,
  getContext: () => ({
    commands: buildPaletteCommands(),
    threads: state.threads,
  }),
  onSelectThread: (thread) => {
    if (isWideViewport()) {
      const bucket = thread.trashed_at != null ? "trash" : thread.record?.state?.phase === "working" || thread.record?.state?.phase === "waiting_agent" ? "working" : thread.record?.state?.phase || "inbox";
      dispatch({ type: "NAVIGATE_BUCKET", bucket });
      dispatch({ type: "SELECT_THREAD", id: thread.id });
    } else {
      dispatch({ type: "OPEN_THREAD", id: thread.id });
    }
  },
  onClose: () => {
    if (state.palette.tag === "Open") {
      dispatch({ type: "PALETTE_CLOSE" });
    }
  },
});

function dispatch(action) {
  const prev = state;
  state = reduce(state, action);

  if (state.theme !== prev.theme) {
    writeStoredTheme(state.theme);
    applyThemeAttribute();
  }
  if (state.listWidth !== prev.listWidth) {
    writeStoredListWidth(state.listWidth);
    applyListWidthStyle();
  }
  if (prev.view.tag !== state.view.tag || prev.lastBucket !== state.lastBucket) {
    pendingPurgeId = null;
  }

  if (state.palette.tag === "Open" && !palette.isOpen()) {
    palette.open();
  } else if (state.palette.tag === "Closed" && palette.isOpen()) {
    palette.close();
  }

  render();
  syncCalm();

  if (state.view.tag === "Settings" && prev.view.tag !== "Settings") {
    void loadAdminConsoleData();
  }

  const active = activeThreadOf(state);
  if (active && (state.view.tag === "Thread" || (state.view.tag === "Queue" && isWideViewport()))) {
    void ensureThreadArtifact(active.id);
  }
}

function syncCalm() {
  const counts = bucketCounts(state.threads, state.trashedThreads);
  const bucket = state.view.tag === "Queue" ? state.view.bucket : state.lastBucket;
  const shouldShow =
    (state.view.tag === "Queue" || (isWideViewport() && state.view.tag === "Thread")) &&
    bucket === "inbox" &&
    counts.inbox === 0 &&
    state.sync.tag !== "AuthRequired";
  calm.sync(shouldShow, state.calm.tag);
}

async function loadNormalizedArtifact(artifactId) {
  if (!artifactId) return null;
  const raw = await api.getArtifact(artifactId);
  if (!raw) return null;

  const kind = raw.artifact?.kind ?? raw.kind;
  let comments = null;
  let answersEnvelope = null;
  let revisions = Array.isArray(raw.revisions) ? raw.revisions : null;

  if (!demoMode) {
    const revPromise =
      kind === "markdown" || kind === "html" || kind === "diff" || (raw.artifact?.current_rev || 1) > 1
        ? api.getArtifactRevisions(artifactId).catch(() => null)
        : Promise.resolve(null);

    if (kind === "markdown" || kind === "html") {
      const [cRes, rRes] = await Promise.all([api.getArtifactComments(artifactId).catch(() => null), revPromise]);
      comments = Array.isArray(cRes?.comments) ? cRes.comments : [];
      if (Array.isArray(rRes?.revisions) && rRes.revisions.length > 0) revisions = rRes.revisions;
    } else if (kind === "form") {
      const [aRes, rRes] = await Promise.all([api.getArtifactAnswers(artifactId).catch(() => null), revPromise]);
      answersEnvelope = aRes;
      if (Array.isArray(rRes?.revisions) && rRes.revisions.length > 0) revisions = rRes.revisions;
    } else {
      const rRes = await revPromise;
      if (Array.isArray(rRes?.revisions) && rRes.revisions.length > 0) revisions = rRes.revisions;
    }
  }

  const normalized = normalizeArtifact(raw, { comments, answersEnvelope });
  if (normalized && revisions) {
    normalized.revisions = revisions;
  }
  return normalized;
}

async function ensureThreadArtifact(threadId) {
  if (demoMode || !threadId || artifactLoadsInFlight.has(threadId)) return;
  const current =
    state.threads.find((t) => t.id === threadId) ||
    state.trashedThreads.find((t) => t.id === threadId);
  if (!current) return;
  const needsArtifact = !current.artifact;
  const needsMessages = !messagesLoadedFor.has(threadId);
  if (!needsArtifact && !needsMessages) return;

  artifactLoadsInFlight.add(threadId);
  try {
    const messagesPromise = needsMessages
      ? api
          .listMessages(threadId)
          .then((msgs) => {
            messagesLoadedFor.add(threadId);
            return msgs;
          })
          .catch(() => null)
      : Promise.resolve(null);

    let artifactId = current.artifact_id || null;
    let loaded = current.artifact || null;
    if (needsArtifact) {
      if (!artifactId) {
        const listed = await api.listArtifacts({ limit: 100 }).catch(() => null);
        const match = (listed?.artifacts || []).find((a) => a.thread_id === threadId);
        artifactId = match?.id || null;
      }
      if (artifactId) {
        loaded = await loadNormalizedArtifact(artifactId);
      }
    }

    const hydratedMessages = await messagesPromise;
    const latest =
      state.threads.find((t) => t.id === threadId) ||
      state.trashedThreads.find((t) => t.id === threadId) ||
      current;
    const prevMsgs = Array.isArray(latest.messages) ? latest.messages : [];
    const messagesChanged =
      Array.isArray(hydratedMessages) &&
      (hydratedMessages.length !== prevMsgs.length ||
        hydratedMessages.some((m, i) => m.id !== prevMsgs[i]?.id || m.body !== prevMsgs[i]?.body));
    const artifactChanged = Boolean(needsArtifact && loaded);
    if (!artifactChanged && !messagesChanged) return;

    dispatch({
      type: "THREAD_UPSERT",
      thread: {
        ...latest,
        artifact_id: artifactId ?? latest.artifact_id,
        artifact_kind: latest.artifact_kind ?? loaded?.kind,
        artifact: loaded ?? latest.artifact,
        messages: messagesChanged ? hydratedMessages : latest.messages,
      },
    });
  } catch (err) {
    dispatch({ type: "NOTICE_ERROR", text: err?.message || "Failed to load thread details." });
  } finally {
    artifactLoadsInFlight.delete(threadId);
  }
}

async function runThreadCommand(threadId, action) {
  try {
    const res = await api.sendCommand(threadId, action);
    const nextState =
      res?.next?.state || { phase: action === "settle" ? "settled" : action === "snooze" ? "snoozed" : "working" };
    dispatch({
      type: "THREAD_PHASE_CHANGED",
      id: threadId,
      state: nextState,
      approval: res?.next?.approval,
    });
    if (state.view.tag === "Thread" && state.view.id === threadId && (action === "settle" || action === "snooze")) {
      dispatch({ type: "CLOSE_OR_BACK" });
    }
    const counts = bucketCounts(state.threads, state.trashedThreads);
    if (state.view.tag === "Queue" && state.view.bucket === "inbox" && counts.inbox === 0) {
      dispatch({ type: "NOTICE_CLEAR" });
    } else {
      dispatch({ type: "NOTICE_INFO", text: COMMAND_NOTICE_LABELS[action] || "Updated thread." });
    }
  } catch (err) {
    dispatch({ type: "NOTICE_ERROR", text: err?.message || "Command failed." });
  }
}

async function runBulkCommand(ids, action) {
  const targets = [...new Set(ids || [])];
  if (targets.length === 0) return;
  if (action === "trash") {
    await runTrashThreads(targets);
    return;
  }
  let okCount = 0;
  let lastError = null;
  for (const id of targets) {
    try {
      const res = await api.sendCommand(id, action);
      const nextState =
        res?.next?.state || { phase: action === "settle" ? "settled" : action === "snooze" ? "snoozed" : "working" };
      dispatch({
        type: "THREAD_PHASE_CHANGED",
        id,
        state: nextState,
        approval: res?.next?.approval,
      });
      okCount += 1;
    } catch (err) {
      lastError = err;
    }
  }
  dispatch({ type: "BULK_CLEAR" });
  if (lastError && okCount === 0) {
    dispatch({ type: "NOTICE_ERROR", text: lastError?.message || "Bulk action failed." });
  } else if (okCount > 0) {
    const verb = action === "snooze" ? "Snoozed" : "Settled";
    dispatch({ type: "NOTICE_INFO", text: `${verb} ${okCount} ${okCount === 1 ? "thread" : "threads"}.` });
  }
}

async function runTrashThreads(ids) {
  const targets = [...new Set(ids || [])];
  if (targets.length === 0) return;
  const trashedIds = [];
  let lastError = null;

  for (const id of targets) {
    try {
      const res = await api.trashThread(id);
      dispatch({
        type: "THREAD_TRASHED",
        id,
        trashed_at: res?.trashed_at,
        purge_at: res?.purge_at,
      });
      trashedIds.push(id);
    } catch (err) {
      lastError = err;
    }
  }

  dispatch({ type: "BULK_CLEAR" });
  if (trashedIds.length === 0 && lastError) {
    dispatch({ type: "NOTICE_ERROR", text: lastError?.message || "Failed to move to Trash." });
    return;
  }
  if (trashedIds.length > 0) {
    dispatch({
      type: "NOTICE_INFO",
      text: trashedIds.length === 1 ? "Moved to Trash." : `Moved ${trashedIds.length} threads to Trash.`,
      undo: { kind: "restore_threads", ids: trashedIds },
    });
  }
}

async function runRestoreThreads(ids) {
  const targets = [...new Set(ids || [])];
  if (targets.length === 0) return;
  let okCount = 0;
  let lastError = null;
  for (const id of targets) {
    try {
      await api.restoreThread(id);
      dispatch({ type: "THREAD_RESTORED", id });
      okCount += 1;
    } catch (err) {
      lastError = err;
    }
  }
  if (okCount === 0 && lastError) {
    dispatch({ type: "NOTICE_ERROR", text: lastError?.message || "Restore failed." });
  } else if (okCount > 0) {
    dispatch({
      type: "NOTICE_INFO",
      text: okCount === 1 ? "Restored from Trash." : `Restored ${okCount} threads.`,
    });
  }
}

async function runPurgeThread(id) {
  try {
    await api.purgeThread(id);
    pendingPurgeId = null;
    dispatch({ type: "THREAD_PURGED", id });
    dispatch({ type: "NOTICE_INFO", text: "Deleted permanently." });
  } catch (err) {
    dispatch({ type: "NOTICE_ERROR", text: err?.message || "Permanent delete failed." });
  }
}

async function refreshTrash() {
  try {
    const res = await api.listTrash();
    dispatch({ type: "TRASH_LOADED", threads: res?.threads || [] });
  } catch (err) {
    if (err?.status !== 401 && err?.status !== 403 && err?.status !== 404) {
      // Non-fatal: keep active threads usable even if Trash endpoint is unavailable.
    }
  }
}

async function refreshThreads() {
  try {
    const threads = await api.listThreads();
    messagesLoadedFor.clear();
    dispatch({ type: "THREADS_LOADED", threads });
    void refreshTrash();
    void applyPendingDeepLink();
  } catch (err) {
    if (err?.status === 401 || err?.status === 403) {
      dispatch({ type: "SYNC_AUTH_REQUIRED" });
    } else {
      dispatch({ type: "SYNC_OFFLINE", error: err?.message || "Failed to load threads" });
    }
  }
}

async function loadAdminConsoleData() {
  adminState = { ...adminState, tag: "Loading", devicesError: null, tokensError: null };
  if (state.view.tag === "Settings") renderSettingsAdminSlots();

  const [devRes, tokRes, statusRes] = await Promise.allSettled([
    api.listPendingDevices(),
    api.listTokens(),
    api.getAdminStatus(),
  ]);

  const next = {
    tag: "Loaded",
    devices: [],
    devicesUnsupported: false,
    devicesError: null,
    tokens: [],
    tokensError: null,
    status: null,
    statusUnsupported: false,
  };

  if (devRes.status === "fulfilled") {
    next.devices = Array.isArray(devRes.value?.devices) ? devRes.value.devices : [];
    next.devicesUnsupported = Boolean(devRes.value?.unsupported);
  } else {
    next.devicesError = devRes.reason?.message || "Unable to load pending devices.";
  }

  if (tokRes.status === "fulfilled") {
    next.tokens = Array.isArray(tokRes.value) ? tokRes.value : [];
  } else {
    next.tokensError = tokRes.reason?.message || "Unable to load tokens.";
  }

  if (statusRes.status === "fulfilled") {
    next.status = statusRes.value;
    next.statusUnsupported = statusRes.value === null;
  } else {
    next.status = null;
    next.statusUnsupported = true;
  }

  adminState = next;
  if (state.view.tag === "Settings") renderSettingsAdminSlots();
}

function reconnectEvents() {
  if (typeof unsubscribeEvents === "function") {
    unsubscribeEvents();
    unsubscribeEvents = null;
  }
  unsubscribeEvents = api.subscribeEvents({
    onConnecting: () => dispatch({ type: "SYNC_CONNECTING" }),
    onLive: (cursor) => dispatch({ type: "SYNC_LIVE", cursor }),
    onAuthRequired: () => dispatch({ type: "SYNC_AUTH_REQUIRED" }),
    onOffline: (error) => dispatch({ type: "SYNC_OFFLINE", error }),
    onEvent: () => void refreshThreads(),
  });
}

function renderSidebar() {
  const counts = bucketCounts(state.threads, state.trashedThreads);
  dom.navList.replaceChildren();

  for (const bucket of BUCKETS) {
    const active =
      (state.view.tag === "Queue" && state.view.bucket === bucket) ||
      (state.view.tag === "Thread" && isWideViewport() && state.lastBucket === bucket);
    const btn = el("button", `nav-item ${active ? "is-active" : ""}`);
    btn.type = "button";
    btn.dataset.bucket = bucket;
    btn.setAttribute("aria-current", active ? "page" : "false");

    btn.append(el("span", "nav-label", BUCKET_LABELS[bucket]), el("span", "nav-count", String(counts[bucket])));
    btn.addEventListener("click", () => dispatch({ type: "NAVIGATE_BUCKET", bucket }));
    dom.navList.append(btn);
  }

  dom.searchNavBtn.classList.toggle("is-active", state.view.tag === "Search");
  dom.settingsNavBtn.classList.toggle("is-active", state.view.tag === "Settings");

  const syncDisplay = syncDisplayOf(state.sync);
  dom.syncBadge.dataset.sync = syncDisplay.attr;
  dom.syncBadge.textContent = syncDisplay.text;
  dom.syncBadge.hidden = !syncDisplay.visible;
  if (dom.sidebarFoot) {
    dom.sidebarFoot.hidden = !syncDisplay.visible;
  }

  dom.sidebar.classList.toggle("is-open", state.drawerOpen);
  dom.sidebar.setAttribute("aria-hidden", !isWideViewport() && !state.drawerOpen ? "true" : "false");
  dom.backdrop.hidden = !state.drawerOpen;
  dom.menuBtn.setAttribute("aria-expanded", state.drawerOpen ? "true" : "false");
}

function renderHeader() {
  const counts = bucketCounts(state.threads, state.trashedThreads);
  const activeBucket = state.view.tag === "Queue" ? state.view.bucket : state.lastBucket;

  if (state.view.tag === "Queue" || (state.view.tag === "Thread" && isWideViewport())) {
    dom.pageTitle.textContent = BUCKET_LABELS[activeBucket] || "Inbox";
    if (activeBucket === "inbox") {
      dom.toZeroCounter.hidden = false;
      dom.toZeroCounter.textContent = `${counts.inbox} to zero`;
    } else {
      dom.toZeroCounter.hidden = true;
    }
  } else if (state.view.tag === "Thread") {
    const t = activeThreadOf(state);
    dom.pageTitle.textContent = t ? t.title : "Thread";
    dom.toZeroCounter.hidden = true;
  } else if (state.view.tag === "Search") {
    dom.pageTitle.textContent = "Search";
    dom.toZeroCounter.hidden = true;
  } else if (state.view.tag === "Settings") {
    dom.pageTitle.textContent = "Settings";
    dom.toZeroCounter.hidden = true;
  }

  if (state.notice.tag === "None") {
    dom.noticeBar.hidden = true;
    dom.noticeBar.replaceChildren();
  } else {
    dom.noticeBar.hidden = false;
    dom.noticeBar.className = `notice-bar ${state.notice.tag === "Error" ? "is-error" : "is-info"}`;
    const actions = el("div", "notice-actions");
    if (state.notice.tag === "Info" && state.notice.undo?.kind === "restore_threads") {
      const undoIds = [...state.notice.undo.ids];
      const undoBtn = el("button", "btn btn-secondary notice-undo-btn", "Undo");
      undoBtn.type = "button";
      undoBtn.addEventListener("click", () => void runRestoreThreads(undoIds));
      actions.append(undoBtn);
    }
    const dismiss = el("button", "btn btn-quiet notice-dismiss", "Dismiss");
    dismiss.type = "button";
    dismiss.addEventListener("click", () => dispatch({ type: "NOTICE_CLEAR" }));
    actions.append(dismiss);
    dom.noticeBar.replaceChildren(el("span", null, state.notice.text), actions);
  }
}

function renderBulkBar(bucket) {
  if (bucket === "trash" || state.selectedIds.length === 0) {
    dom.bulkBar.hidden = true;
    dom.bulkBar.replaceChildren();
    return;
  }

  dom.bulkBar.hidden = false;
  const count = el("span", "bulk-count", `${state.selectedIds.length} selected`);
  const actions = el("div", "bulk-actions");
  const ids = [...state.selectedIds];

  const makeBtn = (label, cls, onClick) => {
    const b = el("button", `btn ${cls}`, label);
    b.type = "button";
    b.addEventListener("click", onClick);
    return b;
  };

  actions.append(
    makeBtn("Snooze", "btn-secondary", () => void runBulkCommand(ids, "snooze")),
    makeBtn("Settle", "btn-primary", () => void runBulkCommand(ids, "settle")),
    makeBtn("Trash", "btn-danger", () => void runBulkCommand(ids, "trash")),
    makeBtn("Clear", "btn-quiet", () => dispatch({ type: "BULK_CLEAR" })),
  );

  dom.bulkBar.replaceChildren(count, actions);
}

function renderThreadList(bucket) {
  const list = visibleThreads(state);
  renderBulkBar(bucket);

  if (list.length === 0) {
    const empty = el("div", "empty-state");
    empty.append(
      el(
        "p",
        null,
        bucket === "inbox" ? "Inbox is clear." : `No threads in ${BUCKET_LABELS[bucket]}.`,
      ),
    );
    dom.listContent.replaceChildren(empty);
    return;
  }

  const active = activeThreadOf(state);
  const checkedSet = new Set(state.selectedIds);
  const ul = el("ul", "thread-list");
  ul.setAttribute("role", "list");

  list.forEach((thread, idx) => {
    const isSelected = active ? active.id === thread.id : idx === state.selectedIndex;
    const isChecked = checkedSet.has(thread.id);
    const li = el(
      "li",
      `thread-row ${isSelected ? "is-selected" : ""} ${isChecked ? "is-checked" : ""}`,
    );
    li.dataset.threadId = thread.id;

    const topWrap = el("div", "thread-row-top-wrap");

    if (bucket !== "trash") {
      const checkBtn = el("button", "row-check-btn");
      checkBtn.type = "button";
      checkBtn.setAttribute("role", "checkbox");
      checkBtn.setAttribute("aria-checked", isChecked ? "true" : "false");
      checkBtn.setAttribute("aria-label", `Select ${thread.title}`);
      const box = el("span", "row-check-box");
      if (isChecked) box.append(makeCheckSvg());
      checkBtn.append(box);
      checkBtn.addEventListener("click", (e) => {
        e.stopPropagation();
        dispatch({ type: "BULK_TOGGLE", id: thread.id });
      });
      topWrap.append(checkBtn);
    }

    const mainBtn = el("button", "thread-row-main");
    mainBtn.type = "button";
    mainBtn.addEventListener("click", () => {
      if (isWideViewport()) {
        if (state.view.tag === "Thread") {
          dispatch({ type: "OPEN_THREAD", id: thread.id });
        } else {
          dispatch({ type: "SELECT_THREAD", id: thread.id });
        }
      } else {
        dispatch({ type: "OPEN_THREAD", id: thread.id });
      }
    });

    const top = el("div", "thread-row-top");
    top.append(
      el("span", "thread-title", thread.title),
      el("span", "meta-text", formatAge(bucket === "trash" ? thread.trashed_at : thread.updated_at)),
    );

    const meta = el("div", "thread-row-meta");
    if (bucket === "trash") {
      meta.append(el("span", "meta-status meta-status-danger", formatPurgeCountdown(thread.purge_at)));
    } else {
      if (thread.record?.approval?.pending) {
        meta.append(el("span", "meta-status meta-status-approval", "Needs approval"));
      }
      if (thread.record?.state?.owner) {
        meta.append(el("span", "meta-text", thread.record.state.owner));
      }
    }

    mainBtn.append(top);
    if (meta.childNodes.length > 0) mainBtn.append(meta);
    if (thread.summary) {
      mainBtn.append(el("p", "thread-summary", thread.summary));
    }
    topWrap.append(mainBtn);

    if (bucket !== "settled" && bucket !== "trash") {
      const actions = el("div", "thread-row-actions");
      const settleBtn = el("button", "btn btn-quiet row-settle-btn", "Settle");
      settleBtn.type = "button";
      settleBtn.setAttribute("aria-label", `Settle ${thread.title}`);
      settleBtn.addEventListener("click", (e) => {
        e.stopPropagation();
        void runThreadCommand(thread.id, "settle");
      });
      actions.append(settleBtn);
      topWrap.append(actions);
    }

    li.append(topWrap);

    if (bucket === "trash") {
      const trashControls = el("div", "trash-row-controls");
      const restoreBtn = el("button", "btn btn-secondary trash-restore-btn", "Restore");
      restoreBtn.type = "button";
      restoreBtn.addEventListener("click", (e) => {
        e.stopPropagation();
        void runRestoreThreads([thread.id]);
      });
      trashControls.append(restoreBtn);

      if (pendingPurgeId === thread.id) {
        const confirmBtn = el("button", "btn btn-danger trash-confirm-purge-btn", "Confirm delete");
        confirmBtn.type = "button";
        confirmBtn.addEventListener("click", (e) => {
          e.stopPropagation();
          void runPurgeThread(thread.id);
        });
        const cancelBtn = el("button", "btn btn-quiet", "Cancel");
        cancelBtn.type = "button";
        cancelBtn.addEventListener("click", (e) => {
          e.stopPropagation();
          pendingPurgeId = null;
          render();
        });
        trashControls.append(confirmBtn, cancelBtn);
      } else {
        const deleteBtn = el("button", "btn btn-quiet trash-delete-btn", "Delete permanently");
        deleteBtn.type = "button";
        deleteBtn.addEventListener("click", (e) => {
          e.stopPropagation();
          pendingPurgeId = thread.id;
          render();
        });
        trashControls.append(deleteBtn);
      }
      li.append(trashControls);
    }

    ul.append(li);
  });

  dom.listContent.replaceChildren(ul);
}

function renderArtifactForThread(thread) {
  const art = thread.artifact;
  if (!art) return null;

  const artifactId = thread.artifact_id || art.id;
  const artifactRev = art.artifact_rev ?? art.rev;

  if (art.kind === "markdown") {
    return renderMarkdownArtifact(art, {
      onAddComment: async (anchor, body, anchorKind = "selection") => {
        try {
          const added = await api.addArtifactComment(artifactId, anchorKind, anchor, body);
          if (!added) return false;
          const normalized = {
            ...added,
            anchor: added.anchor ?? added.anchor_target ?? anchor,
          };
          const latest = state.threads.find((t) => t.id === thread.id) || thread;
          const latestArt = latest.artifact || art;
          dispatch({
            type: "THREAD_UPSERT",
            thread: {
              ...latest,
              artifact: { ...latestArt, comments: [...(latestArt.comments || []), normalized] },
            },
          });
          dispatch({ type: "NOTICE_CLEAR" });
          return true;
        } catch (err) {
          dispatch({ type: "NOTICE_ERROR", text: err?.message || "Failed to post comment." });
          return false;
        }
      },
    });
  }

  if (art.kind === "form") {
    return renderFormArtifact(art, {
      onSubmit: async (payload) => {
        try {
          const submitPayload = {
            ...payload,
            artifact_rev: payload.artifact_rev ?? artifactRev,
          };
          const result = await api.submitArtifactAnswers(artifactId, submitPayload);
          if (result.conflict) {
            const latest = state.threads.find((t) => t.id === thread.id) || thread;
            dispatch({
              type: "THREAD_UPSERT",
              thread: {
                ...latest,
                artifact: { ...(latest.artifact || art), conflict: { server_rev: result.server_rev } },
              },
            });
            dispatch({
              type: "NOTICE_ERROR",
              text: "This form changed before you submitted. Review the updated version and submit again.",
            });
            return;
          }

          const [freshArtifact] = await Promise.all([
            loadNormalizedArtifact(artifactId).catch(() => null),
            refreshThreads(),
          ]);

          const latest = state.threads.find((t) => t.id === thread.id) || thread;
          const submittedAt =
            result.answer?.created_at ?? freshArtifact?.submittedAt ?? Math.floor(Date.now() / 1000);
          const nextArtifact = freshArtifact
            ? { ...freshArtifact, submittedAt, conflict: null }
            : {
                ...(latest.artifact || art),
                server_rev: result.server_rev,
                answers: { ...payload.answers },
                submittedAt,
                conflict: null,
              };
          dispatch({
            type: "THREAD_UPSERT",
            thread: { ...latest, artifact_id: artifactId, artifact: nextArtifact },
          });
          dispatch({ type: "NOTICE_CLEAR" });
        } catch (err) {
          dispatch({ type: "NOTICE_ERROR", text: err?.message || "Form submission failed." });
        }
      },
      onReload: async () => {
        const reloadId = thread.artifact_id || thread.artifact?.id;
        if (!reloadId) return;
        try {
          const fresh = await loadNormalizedArtifact(reloadId);
          if (fresh) {
            const latest = state.threads.find((t) => t.id === thread.id) || thread;
            dispatch({
              type: "THREAD_UPSERT",
              thread: { ...latest, artifact_id: reloadId, artifact: fresh },
            });
            dispatch({ type: "NOTICE_CLEAR" });
          }
        } catch (err) {
          dispatch({ type: "NOTICE_ERROR", text: err?.message || "Failed to reload artifact." });
        }
      },
    });
  }

  if (art.kind === "diff") {
    return renderDiffArtifact(art, {
      onHunkDecision: async (hunkId, decision) => {
        try {
          const res = await api.reviewHunk(artifactId, hunkId, decision, artifactRev);
          const persistedState = res?.state ?? hunkStateFromAction(decision);
          const latest = state.threads.find((t) => t.id === thread.id) || thread;
          const latestArt = latest.artifact || art;
          dispatch({
            type: "THREAD_UPSERT",
            thread: {
              ...latest,
              artifact: {
                ...latestArt,
                decisions: { ...(latestArt.decisions || {}), [hunkId]: persistedState },
              },
            },
          });
          dispatch({ type: "NOTICE_CLEAR" });
          return persistedState;
        } catch (err) {
          dispatch({ type: "NOTICE_ERROR", text: err?.message || "Hunk review failed." });
          return false;
        }
      },
    });
  }

  if (art.kind === "gallery") {
    return renderGalleryArtifact(art, {
      onGalleryDecide: async (itemId, action) => {
        try {
          const res = await api.decideGalleryItem(artifactId, itemId, action, artifactRev);
          const decision =
            res?.decision || (action === "pick" ? "picked" : action === "remove" ? "removed" : "unreviewed");
          const latest = state.threads.find((t) => t.id === thread.id) || thread;
          const latestArt = latest.artifact || art;
          const nextItems = (latestArt.items || []).map((it) => {
            if (it.id !== itemId) return it;
            if (decision === "picked") return { ...it, picked: true, removed: false, decision };
            if (decision === "removed") return { ...it, picked: false, removed: true, decision };
            return { ...it, picked: false, removed: false, decision };
          });
          dispatch({
            type: "THREAD_UPSERT",
            thread: {
              ...latest,
              artifact: { ...latestArt, items: nextItems },
            },
          });
          dispatch({ type: "NOTICE_CLEAR" });
          return true;
        } catch (err) {
          dispatch({ type: "NOTICE_ERROR", text: err?.message || "Gallery decision failed." });
          return false;
        }
      },
    });
  }

  if (art.kind === "dashboard") {
    return renderDashboardArtifact(art);
  }

  return null;
}

function renderThreadDetailIntoMain(thread, { showBackButton }) {
  if (!thread) {
    const missing = el("div", "empty-state");
    missing.append(el("p", null, "Select a thread to preview."));
    if (showBackButton) {
      const back = el("button", "btn btn-secondary", "Back to queue");
      back.type = "button";
      back.addEventListener("click", () => dispatch({ type: "CLOSE_OR_BACK" }));
      missing.append(back);
    }
    dom.mainContent.replaceChildren(missing);
    return;
  }

  const wrap = el("div", "thread-detail");
  const isTrashed = thread.trashed_at != null;

  const toolbar = el("div", "thread-toolbar");
  if (showBackButton) {
    const backBtn = el("button", "btn btn-quiet", "Back");
    backBtn.type = "button";
    backBtn.addEventListener("click", () => dispatch({ type: "CLOSE_OR_BACK" }));
    toolbar.append(backBtn);
  } else {
    toolbar.append(el("h2", "thread-detail-title", thread.title));
  }

  const cmdGroup = el("div", "thread-commands");
  if (isTrashed) {
    const restoreBtn = el("button", "btn btn-primary", "Restore");
    restoreBtn.type = "button";
    restoreBtn.addEventListener("click", () => void runRestoreThreads([thread.id]));
    cmdGroup.append(restoreBtn);

    if (pendingPurgeId === thread.id) {
      const confirmBtn = el("button", "btn btn-danger", "Confirm delete");
      confirmBtn.type = "button";
      confirmBtn.addEventListener("click", () => void runPurgeThread(thread.id));
      const cancelBtn = el("button", "btn btn-quiet", "Cancel");
      cancelBtn.type = "button";
      cancelBtn.addEventListener("click", () => {
        pendingPurgeId = null;
        lastDetailSig = null;
        render();
      });
      cmdGroup.append(confirmBtn, cancelBtn);
    } else {
      const purgeBtn = el("button", "btn btn-secondary", "Delete permanently");
      purgeBtn.type = "button";
      purgeBtn.addEventListener("click", () => {
        pendingPurgeId = thread.id;
        lastDetailSig = null;
        render();
      });
      cmdGroup.append(purgeBtn);
    }
  } else {
    const snoozeBtn = el("button", "btn btn-secondary", "Snooze");
    snoozeBtn.type = "button";
    snoozeBtn.addEventListener("click", () => void runThreadCommand(thread.id, "snooze"));

    const settleBtn = el("button", "btn btn-primary", "Settle");
    settleBtn.type = "button";
    settleBtn.addEventListener("click", () => void runThreadCommand(thread.id, "settle"));

    const trashBtn = el("button", "btn btn-quiet thread-trash-btn", "Trash");
    trashBtn.type = "button";
    trashBtn.addEventListener("click", () => void runTrashThreads([thread.id]));

    cmdGroup.append(snoozeBtn, settleBtn, trashBtn);
  }
  toolbar.append(cmdGroup);
  wrap.append(toolbar);

  if (isTrashed) {
    const meta = el("div", "thread-meta-bar");
    meta.append(el("span", "meta-status meta-status-danger", formatPurgeCountdown(thread.purge_at)));
    wrap.append(meta);
  } else if (thread.record?.approval?.approved_by === "human") {
    const meta = el("div", "thread-meta-bar");
    meta.append(el("span", "meta-status meta-status-approved", "Approved"));
    wrap.append(meta);
  } else if (thread.record?.approval?.pending) {
    const meta = el("div", "thread-meta-bar");
    meta.append(el("span", "meta-status meta-status-approval", "Needs approval"));
    wrap.append(meta);
  }

  const artifactNode = renderArtifactForThread(thread);
  if (artifactNode) {
    wrap.append(artifactNode);
  }

  const msgSection = el("section", "messages-section");
  msgSection.append(el("h3", "section-heading", "Messages"));

  const msgList = el("div", "message-list");
  for (const m of thread.messages || []) {
    const item = el("article", "message-card");
    const mHead = el("div", "message-head");
    mHead.append(
      el("strong", "message-author", m.author || "unknown"),
      el("span", "meta-text", formatAge(m.created_at)),
    );
    item.append(mHead, el("p", "message-body", formatMessageBody(m.body)));
    msgList.append(item);
  }
  if ((thread.messages || []).length === 0) {
    msgList.append(el("p", "meta-text", "No messages yet."));
  }
  msgSection.append(msgList);

  if (!isTrashed) {
    const replyForm = el("form", "reply-form");
    const replyInput = el("input", "text-input");
    replyInput.type = "text";
    replyInput.placeholder = "Write a reply";
    replyInput.setAttribute("aria-label", "Reply to thread");
    const replyBtn = el("button", "btn btn-secondary", "Send");
    replyBtn.type = "submit";
    replyForm.append(replyInput, replyBtn);
    replyForm.addEventListener("submit", async (e) => {
      e.preventDefault();
      const text = replyInput.value.trim();
      if (!text) return;
      try {
        const msg = await api.postMessage(thread.id, text);
        dispatch({
          type: "THREAD_UPSERT",
          thread: { ...thread, messages: [...(thread.messages || []), msg] },
        });
        replyInput.value = "";
      } catch (err) {
        dispatch({ type: "NOTICE_ERROR", text: err?.message || "Reply failed." });
      }
    });
    msgSection.append(replyForm);
  }

  wrap.append(msgSection);
  dom.mainContent.replaceChildren(wrap);
}

function renderAuthGate() {
  dom.workspacePane.classList.remove("is-split");
  dom.listPane.hidden = true;
  dom.detailPane.hidden = false;
  dom.calmMount.hidden = true;
  dom.calmMount.replaceChildren();
  dom.mainContent.hidden = false;
  lastDetailSig = "auth-gate";

  const gate = el("section", "auth-gate");
  gate.append(el("h2", "auth-gate-title", "Sign in to Postbox"));
  gate.append(el("p", "meta-text", "Enter your Postbox bearer token to load threads and live updates."));

  const form = el("form", "token-form");
  const input = el("input", "text-input");
  input.type = "password";
  input.value = loadStoredToken();
  input.placeholder = "Paste bearer token";
  input.autocomplete = "off";
  input.autocapitalize = "off";
  input.setAttribute("autocorrect", "off");
  input.spellcheck = false;
  input.setAttribute("aria-label", "Bearer token");

  const submit = el("button", "btn btn-primary", "Sign in");
  submit.type = "submit";
  form.append(input, submit);
  form.addEventListener("submit", (e) => {
    e.preventDefault();
    const nextToken = input.value.trim();
    saveStoredToken(nextToken);
    dispatch({ type: "NOTICE_CLEAR" });
    if (!demoMode) {
      reconnectEvents();
      void refreshThreads();
    }
  });

  gate.append(form);
  dom.mainContent.replaceChildren(gate);
}

function renderWorkspaceQueueOrThread() {
  const wide = isWideViewport();
  const bucket = state.view.tag === "Queue" ? state.view.bucket : state.lastBucket;
  const list = visibleThreads(state);
  const inboxZero = bucket === "inbox" && list.length === 0;

  if (wide) {
    dom.workspacePane.classList.add("is-split");
    dom.listPane.hidden = false;
    dom.detailPane.hidden = false;
    renderThreadList(bucket);

    if (inboxZero) {
      lastDetailSig = "calm";
      dom.mainContent.replaceChildren();
      dom.mainContent.hidden = true;
      calm.renderInto(dom.calmMount, state.calm, {
        onNextPainting: () => calm.nextPainting(),
      });
      return;
    }

    dom.calmMount.hidden = true;
    dom.calmMount.replaceChildren();
    dom.mainContent.hidden = false;

    const thread = activeThreadOf(state);
    const sig = {
      kind: "thread",
      id: thread?.id || null,
      artifact: thread?.artifact || null,
      messages: thread?.messages || null,
      record: thread?.record || null,
      trashed_at: thread?.trashed_at || null,
      purge: pendingPurgeId,
      wide: true,
    };
    const unchanged =
      lastDetailSig &&
      typeof lastDetailSig === "object" &&
      lastDetailSig.kind === sig.kind &&
      lastDetailSig.id === sig.id &&
      lastDetailSig.artifact === sig.artifact &&
      lastDetailSig.messages === sig.messages &&
      lastDetailSig.record === sig.record &&
      lastDetailSig.trashed_at === sig.trashed_at &&
      lastDetailSig.purge === sig.purge &&
      lastDetailSig.wide === sig.wide;
    if (!unchanged) {
      lastDetailSig = sig;
      renderThreadDetailIntoMain(thread, { showBackButton: false });
    }
    return;
  }

  // Narrow / single-column layout (< 1024px)
  dom.workspacePane.classList.remove("is-split");
  if (state.view.tag === "Thread") {
    dom.listPane.hidden = true;
    dom.detailPane.hidden = false;
    dom.calmMount.hidden = true;
    dom.calmMount.replaceChildren();
    dom.mainContent.hidden = false;
    lastDetailSig = null;
    renderThreadDetailIntoMain(activeThreadOf(state), { showBackButton: true });
    return;
  }

  if (inboxZero) {
    dom.listPane.hidden = true;
    dom.detailPane.hidden = false;
    dom.mainContent.replaceChildren();
    dom.mainContent.hidden = true;
    lastDetailSig = "calm";
    calm.renderInto(dom.calmMount, state.calm, {
      onNextPainting: () => calm.nextPainting(),
    });
    return;
  }

  dom.listPane.hidden = false;
  dom.detailPane.hidden = true;
  dom.calmMount.hidden = true;
  dom.calmMount.replaceChildren();
  lastDetailSig = null;
  renderThreadList(bucket);
}

function renderSearchView() {
  dom.workspacePane.classList.remove("is-split");
  dom.listPane.hidden = true;
  dom.detailPane.hidden = false;
  dom.calmMount.hidden = true;
  dom.calmMount.replaceChildren();
  dom.mainContent.hidden = false;
  lastDetailSig = "search";

  const wrap = el("div", "search-view");
  const form = el("form", "search-form");
  const input = el("input", "text-input");
  input.type = "search";
  input.value = state.view.query;
  input.placeholder = "Search threads and artifacts";
  input.setAttribute("aria-label", "Search query");
  const submit = el("button", "btn btn-primary", "Search");
  submit.type = "submit";
  form.append(input, submit);

  const runSearch = async (query) => {
    dispatch({ type: "SEARCH_QUERY_CHANGED", query });
    try {
      const results = await api.search(query);
      dispatch({ type: "SEARCH_RESULTS_LOADED", results });
    } catch (err) {
      dispatch({ type: "NOTICE_ERROR", text: err?.message || "Search failed." });
    }
  };

  form.addEventListener("submit", (e) => {
    e.preventDefault();
    void runSearch(input.value);
  });

  const resultsBox = el("div", "search-results");
  if (state.view.query && state.searchResults.length === 0) {
    resultsBox.append(el("p", "mono-meta", "No matching threads."));
  } else {
    for (const hit of state.searchResults) {
      const btn = el("button", "search-hit");
      btn.type = "button";
      btn.append(el("strong", null, hit.title), el("span", "thread-summary", hit.snippet || ""));
      btn.addEventListener("click", () => dispatch({ type: "OPEN_THREAD", id: hit.thread_id }));
      resultsBox.append(btn);
    }
  }

  wrap.append(form, resultsBox);
  dom.mainContent.replaceChildren(wrap);
  input.focus();
}

function renderDevicesSlot(slot) {
  slot.replaceChildren();
  if (adminState.tag === "Loading") {
    slot.append(el("p", "meta-text", "Loading pending device logins..."));
    return;
  }
  if (adminState.devicesUnsupported) {
    slot.append(el("p", "meta-text", "Device login listing is not available on this server."));
    return;
  }
  if (adminState.devicesError) {
    slot.append(el("p", "meta-text", adminState.devicesError));
    return;
  }
  if (adminState.devices.length === 0) {
    slot.append(el("p", "meta-text", "No pending device logins."));
    return;
  }

  const list = el("div", "admin-list");
  for (const dev of adminState.devices) {
    const row = el("div", "admin-row");
    row.dataset.userCode = dev.user_code;
    const info = el("div", "admin-row-info");
    info.append(
      el("span", "admin-code", dev.user_code),
      el("span", "meta-text", `${dev.label || "device"} · scope: ${dev.scope || "agent"}`),
    );
    const actions = el("div", "admin-row-actions");

    const approveBtn = el("button", "btn btn-primary device-approve-btn", "Approve");
    approveBtn.type = "button";
    approveBtn.addEventListener("click", async () => {
      approveBtn.disabled = true;
      try {
        await api.approveDevice(dev.user_code, { scope: dev.scope });
        dispatch({ type: "NOTICE_INFO", text: `Approved device ${dev.user_code}.` });
        await loadAdminConsoleData();
      } catch (err) {
        dispatch({ type: "NOTICE_ERROR", text: err?.message || "Device approval failed." });
        approveBtn.disabled = false;
      }
    });

    const denyBtn = el("button", "btn btn-secondary device-deny-btn", "Deny");
    denyBtn.type = "button";
    denyBtn.addEventListener("click", async () => {
      denyBtn.disabled = true;
      try {
        await api.denyDevice(dev.user_code);
        dispatch({ type: "NOTICE_INFO", text: `Denied device ${dev.user_code}.` });
        await loadAdminConsoleData();
      } catch (err) {
        dispatch({ type: "NOTICE_ERROR", text: err?.message || "Device denial failed." });
        denyBtn.disabled = false;
      }
    });

    actions.append(approveBtn, denyBtn);
    row.append(info, actions);
    list.append(row);
  }
  slot.append(list);
}

function renderTokensSlot(slot) {
  slot.replaceChildren();
  if (mintedSecret) {
    const panel = el("div", "minted-token-panel");
    panel.append(
      el("strong", null, `New token created (${mintedSecret.label})`),
      el("p", "meta-text", "Copy this token now. It is shown once."),
      el("code", "minted-token-secret", mintedSecret.token),
    );
    const actions = el("div", "minted-token-actions");
    const copyBtn = el("button", "btn btn-primary minted-copy-btn", "Copy");
    copyBtn.type = "button";
    copyBtn.addEventListener("click", async () => {
      try {
        if (navigator.clipboard?.writeText) {
          await navigator.clipboard.writeText(mintedSecret.token);
        }
        copyBtn.textContent = "Copied";
        dispatch({ type: "NOTICE_INFO", text: "Token copied to clipboard." });
      } catch {
        dispatch({ type: "NOTICE_ERROR", text: "Clipboard copy unavailable. Copy the token text manually." });
      }
    });
    const dismissBtn = el("button", "btn btn-quiet", "Dismiss");
    dismissBtn.type = "button";
    dismissBtn.addEventListener("click", () => {
      mintedSecret = null;
      renderTokensSlot(slot);
    });
    actions.append(copyBtn, dismissBtn);
    panel.append(actions);
    slot.append(panel);
  }

  if (adminState.tag === "Loading") {
    slot.append(el("p", "meta-text", "Loading tokens..."));
    return;
  }
  if (adminState.tokensError) {
    slot.append(el("p", "meta-text", adminState.tokensError));
    return;
  }
  if (adminState.tokens.length === 0) {
    slot.append(el("p", "meta-text", "No tokens issued."));
    return;
  }

  const list = el("div", "admin-list");
  for (const tok of adminState.tokens) {
    const statusTag = typeof tok.status === "string" ? tok.status : tok.status?.status || "active";
    const isRevoked = statusTag === "revoked";
    const row = el("div", "admin-row");
    row.dataset.tokenId = tok.id;

    const info = el("div", "admin-row-info");
    info.append(
      el("span", "admin-row-title", tok.label || tok.id),
      el(
        "span",
        "meta-text",
        `${tok.scope} · ${tok.principal_id || "unknown"} · ${isRevoked ? "revoked" : "active"}`,
      ),
    );

    const actions = el("div", "admin-row-actions");
    if (!isRevoked) {
      const revokeBtn = el("button", "btn btn-secondary token-revoke-btn", "Revoke");
      revokeBtn.type = "button";
      revokeBtn.addEventListener("click", async () => {
        revokeBtn.disabled = true;
        try {
          await api.revokeToken(tok.id);
          dispatch({ type: "NOTICE_INFO", text: `Revoked token ${tok.label || tok.id}.` });
          await loadAdminConsoleData();
        } catch (err) {
          dispatch({ type: "NOTICE_ERROR", text: err?.message || "Token revoke failed." });
          revokeBtn.disabled = false;
        }
      });
      actions.append(revokeBtn);
    }
    row.append(info, actions);
    list.append(row);
  }
  slot.append(list);
}

function renderStatusSlot(slot) {
  slot.replaceChildren();
  if (adminState.tag === "Loading") {
    slot.append(el("p", "meta-text", "Loading server status..."));
    return;
  }
  if (!adminState.status || adminState.statusUnsupported) {
    slot.append(el("p", "meta-text", "Server status is unavailable on this server version."));
    return;
  }

  const st = adminState.status;
  const grid = el("dl", "status-grid");
  const cells = [
    ["Mode", st.mode || "local"],
    ["Version", st.version || "unknown"],
    ["Database", formatBytes(st.db_bytes)],
    ["Threads", String(st.threads_total ?? 0)],
    ["Artifacts", String(st.artifacts_total ?? 0)],
    ["Trash", String(st.trash_total ?? 0)],
    ["Paintings", String(st.paintings_count ?? 0)],
    ["Push", st.push_enabled ? "Enabled" : "Not configured"],
    ["Uptime", formatUptime(st.uptime_secs)],
  ];
  for (const [k, v] of cells) {
    const cell = el("div", "status-cell");
    cell.append(el("dt", null, k), el("dd", null, v));
    grid.append(cell);
  }
  slot.append(grid);
}

function renderSettingsAdminSlots() {
  const devSlot = document.getElementById("settings-devices-slot");
  const tokSlot = document.getElementById("settings-tokens-slot");
  const stSlot = document.getElementById("settings-status-slot");
  if (devSlot) renderDevicesSlot(devSlot);
  if (tokSlot) renderTokensSlot(tokSlot);
  if (stSlot) renderStatusSlot(stSlot);
}

function renderSettingsView() {
  dom.workspacePane.classList.remove("is-split");
  dom.listPane.hidden = true;
  dom.detailPane.hidden = false;
  dom.calmMount.hidden = true;
  dom.calmMount.replaceChildren();
  dom.mainContent.hidden = false;

  if (lastDetailSig === "settings" && document.querySelector(".settings-view")) {
    // Update theme button active states and admin slots without losing form input focus.
    document.querySelectorAll(".theme-options button").forEach((btn) => {
      const active = btn.dataset.themeOption === state.theme;
      btn.className = `btn ${active ? "btn-primary" : "btn-secondary"}`;
      btn.setAttribute("aria-pressed", active ? "true" : "false");
    });
    renderSettingsAdminSlots();
    return;
  }

  lastDetailSig = "settings";
  const wrap = el("div", "settings-view");

  // 1. Appearance
  const themeSection = el("section", "settings-card");
  themeSection.append(el("h3", "section-heading", "Appearance"));
  const themeSub = el("div", "settings-sub");
  themeSub.append(el("span", "settings-sub-label", "Theme"));
  const themeGroup = el("div", "theme-options");
  for (const t of THEMES) {
    const labelText = t.charAt(0).toUpperCase() + t.slice(1);
    const btn = el("button", `btn ${state.theme === t ? "btn-primary" : "btn-secondary"}`, labelText);
    btn.type = "button";
    btn.dataset.themeOption = t;
    btn.setAttribute("aria-pressed", state.theme === t ? "true" : "false");
    btn.addEventListener("click", () => dispatch({ type: "SET_THEME", theme: t }));
    themeGroup.append(btn);
  }
  themeSub.append(themeGroup);
  themeSection.append(themeSub);
  wrap.append(themeSection);

  // 2. Pending Device Logins
  const devSection = el("section", "settings-card");
  devSection.append(el("h3", "section-heading", "Pending device logins"));
  const devSlot = el("div");
  devSlot.id = "settings-devices-slot";
  devSection.append(devSlot);
  wrap.append(devSection);

  // 3. Access Tokens (Admin list + Create form)
  const adminTokensSection = el("section", "settings-card");
  adminTokensSection.append(el("h3", "section-heading", "Access tokens"));
  const tokSlot = el("div");
  tokSlot.id = "settings-tokens-slot";
  adminTokensSection.append(tokSlot);

  const createForm = el("form", "create-token-form");
  const scopeField = el("label", "field-stack");
  scopeField.append(el("span", "settings-sub-label", "Scope"));
  const scopeSelect = el("select", "select-input");
  scopeSelect.name = "scope";
  scopeSelect.setAttribute("aria-label", "Token scope");
  for (const sc of ["agent", "read", "keep", "human"]) {
    const opt = document.createElement("option");
    opt.value = sc;
    opt.textContent = sc;
    scopeSelect.append(opt);
  }
  scopeField.append(scopeSelect);

  const labelField = el("label", "field-stack");
  labelField.append(el("span", "settings-sub-label", "Label"));
  const labelInput = el("input", "text-input");
  labelInput.type = "text";
  labelInput.name = "label";
  labelInput.placeholder = "ci-runner";
  labelInput.required = true;
  labelInput.setAttribute("aria-label", "Token label");
  labelField.append(labelInput);

  const principalField = el("label", "field-stack");
  principalField.append(el("span", "settings-sub-label", "Principal (optional)"));
  const principalInput = el("input", "text-input");
  principalInput.type = "text";
  principalInput.name = "principal";
  principalInput.placeholder = "agent-ci";
  principalInput.setAttribute("aria-label", "Token principal");
  principalField.append(principalInput);

  const createBtn = el("button", "btn btn-primary create-token-btn", "Create token");
  createBtn.type = "submit";

  createForm.append(scopeField, labelField, principalField, createBtn);
  createForm.addEventListener("submit", async (e) => {
    e.preventDefault();
    const label = labelInput.value.trim();
    if (!label) return;
    createBtn.disabled = true;
    try {
      const created = await api.createToken({
        scope: scopeSelect.value,
        label,
        principal_id: principalInput.value.trim(),
      });
      mintedSecret = { token: created.token, label: created.label || label };
      labelInput.value = "";
      principalInput.value = "";
      dispatch({ type: "NOTICE_INFO", text: "Access token created." });
      await loadAdminConsoleData();
    } catch (err) {
      dispatch({ type: "NOTICE_ERROR", text: err?.message || "Failed to create token." });
    } finally {
      createBtn.disabled = false;
    }
  });
  adminTokensSection.append(createForm);
  wrap.append(adminTokensSection);

  // 4. Server & Storage
  const statusSection = el("section", "settings-card");
  statusSection.append(el("h3", "section-heading", "Server and storage"));
  const statusSlot = el("div");
  statusSlot.id = "settings-status-slot";
  statusSection.append(statusSlot);
  wrap.append(statusSection);

  // 5. Session bearer token
  const storedToken = loadStoredToken();
  const tokenSection = el("section", "settings-card");
  tokenSection.append(el("h3", "section-heading", "Browser session token"));
  tokenSection.append(
    el("p", "meta-text", storedToken ? "Token saved in browser storage." : "No token saved."),
  );
  const tokenForm = el("form", "token-form");
  const tokenInput = el("input", "text-input");
  tokenInput.type = "password";
  tokenInput.value = storedToken;
  tokenInput.placeholder = "Paste bearer token";
  tokenInput.autocomplete = "off";
  tokenInput.autocapitalize = "off";
  tokenInput.setAttribute("autocorrect", "off");
  tokenInput.spellcheck = false;
  tokenInput.setAttribute("aria-label", "Bearer token");
  const saveBtn = el("button", "btn btn-secondary", "Save");
  saveBtn.type = "submit";
  tokenForm.append(tokenInput, saveBtn);
  if (storedToken) {
    const clearBtn = el("button", "btn btn-quiet", "Clear");
    clearBtn.type = "button";
    clearBtn.addEventListener("click", () => {
      saveStoredToken("");
      tokenInput.value = "";
      dispatch({ type: "NOTICE_INFO", text: "Token cleared." });
      if (!demoMode) {
        reconnectEvents();
        void refreshThreads();
      }
    });
    tokenForm.append(clearBtn);
  }
  tokenForm.addEventListener("submit", (e) => {
    e.preventDefault();
    const nextToken = tokenInput.value.trim();
    saveStoredToken(nextToken);
    dispatch({ type: "NOTICE_INFO", text: nextToken ? "Token saved." : "Token cleared." });
    if (!demoMode) {
      reconnectEvents();
      void refreshThreads();
      void loadAdminConsoleData();
    }
  });
  tokenSection.append(tokenForm);
  wrap.append(tokenSection);

  // 6. Keyboard shortcuts
  const keysSection = el("section", "settings-card");
  keysSection.append(el("h3", "section-heading", "Keyboard shortcuts"));
  const shortcuts = [
    ["⌘K / Ctrl+K", "Command palette"],
    ["j / k", "Move selection"],
    ["x", "Toggle bulk select"],
    ["Enter", "Open thread"],
    ["s", "Snooze thread"],
    ["e", "Settle thread"],
    ["Delete", "Move to Trash"],
    ["/", "Search"],
    ["Esc", "Back or close"],
  ];
  const dl = el("dl", "shortcut-list");
  for (const [k, desc] of shortcuts) {
    const row = el("div", "shortcut-row");
    row.append(el("dt", "kbd-chip", k), el("dd", null, desc));
    dl.append(row);
  }
  keysSection.append(dl);
  wrap.append(keysSection);

  dom.mainContent.replaceChildren(wrap);
  renderSettingsAdminSlots();
}

function render() {
  renderSidebar();
  renderHeader();

  if (state.sync.tag === "AuthRequired" && state.view.tag !== "Settings") {
    renderAuthGate();
    return;
  }

  if (state.view.tag === "Queue" || state.view.tag === "Thread") {
    renderWorkspaceQueueOrThread();
  } else if (state.view.tag === "Search") {
    renderSearchView();
  } else if (state.view.tag === "Settings") {
    renderSettingsView();
  }
}

function attachPaneResizer() {
  const handle = dom.paneResizer;
  if (!handle) return;

  handle.addEventListener("pointerdown", (e) => {
    if (e.button !== 0 || !isWideViewport()) return;
    e.preventDefault();
    if (typeof handle.setPointerCapture === "function") {
      handle.setPointerCapture(e.pointerId);
    }
    document.body.classList.add("resizing");
    const left = dom.workspacePane.getBoundingClientRect().left;

    const onMove = (ev) => {
      const nextWidth = clampListWidth(ev.clientX - left);
      dom.workspacePane.style.setProperty("--list-w", `${nextWidth}px`);
      handle.setAttribute("aria-valuenow", String(nextWidth));
    };

    const onUp = (ev) => {
      handle.removeEventListener("pointermove", onMove);
      handle.removeEventListener("pointerup", onUp);
      handle.removeEventListener("pointercancel", onUp);
      document.body.classList.remove("resizing");
      const finalWidth = clampListWidth(ev.clientX - left);
      dispatch({ type: "SET_LIST_WIDTH", width: finalWidth });
    };

    handle.addEventListener("pointermove", onMove);
    handle.addEventListener("pointerup", onUp);
    handle.addEventListener("pointercancel", onUp);
  });

  handle.addEventListener("dblclick", () => {
    dispatch({ type: "SET_LIST_WIDTH", width: DEFAULT_LIST_WIDTH });
  });

  handle.addEventListener("keydown", (e) => {
    if (e.key === "ArrowLeft") {
      e.preventDefault();
      dispatch({ type: "SET_LIST_WIDTH", width: Math.max(MIN_LIST_WIDTH, state.listWidth - RESIZE_KEY_STEP) });
    } else if (e.key === "ArrowRight") {
      e.preventDefault();
      dispatch({ type: "SET_LIST_WIDTH", width: Math.min(MAX_LIST_WIDTH, state.listWidth + RESIZE_KEY_STEP) });
    }
  });
}

// Event bindings
dom.menuBtn.addEventListener("click", () => dispatch({ type: "DRAWER_TOGGLE" }));
dom.drawerCloseBtn.addEventListener("click", () => dispatch({ type: "DRAWER_CLOSE" }));
dom.backdrop.addEventListener("click", () => dispatch({ type: "DRAWER_CLOSE" }));
dom.searchNavBtn.addEventListener("click", () => dispatch({ type: "OPEN_SEARCH", query: "" }));
dom.headerSearchBtn.addEventListener("click", () => dispatch({ type: "OPEN_SEARCH", query: "" }));
dom.headerPaletteBtn.addEventListener("click", () => dispatch({ type: "PALETTE_OPEN" }));
dom.paletteCloseBtn.addEventListener("click", () => dispatch({ type: "PALETTE_CLOSE" }));
dom.settingsNavBtn.addEventListener("click", () => dispatch({ type: "OPEN_SETTINGS" }));
dom.syncBadge.addEventListener("click", () => {
  if (state.sync.tag === "AuthRequired") {
    dispatch({ type: "OPEN_SETTINGS" });
  }
});

window.addEventListener("keydown", (e) => {
  const inEditable = isEditableElement(e.target);
  const action = mapKeyToAction(state, {
    key: e.key,
    metaKey: e.metaKey,
    ctrlKey: e.ctrlKey,
    altKey: e.altKey,
    shiftKey: e.shiftKey,
    inEditable,
  });

  if (action?.type === "TRASH_REQUEST") {
    const check = keyGuard.canRunDestructive({ repeat: e.repeat });
    if (!check.allowed) {
      e.preventDefault();
      dispatch({ type: "NOTICE_INFO", text: "Trash shortcut paused while typing." });
      return;
    }
    e.preventDefault();
    const targets = state.selectedIds.length > 0 ? state.selectedIds : [action.id];
    void runTrashThreads(targets);
    return;
  }

  keyGuard.recordKey(e.key, { inEditable });

  if (!action) return;
  e.preventDefault();
  if (action.type === "COMMAND_THREAD") {
    void runThreadCommand(action.id, action.action);
  } else {
    dispatch(action);
  }
});

let lastWide = isWideViewport();
window.addEventListener("resize", () => {
  const nowWide = isWideViewport();
  if (nowWide !== lastWide) {
    lastWide = nowWide;
    lastDetailSig = null;
    render();
    syncCalm();
  }
});

darkMedia.addEventListener("change", () => {
  applyThemeAttribute();
  if (state.calm.tag !== "Hidden") render();
});

window.addEventListener("hashchange", () => {
  pendingDeepLink = parseDeepLink();
  void applyPendingDeepLink();
});

guardScrollTaps(dom.listContent);
attachPaneResizer();

if ("serviceWorker" in navigator && window.isSecureContext) {
  navigator.serviceWorker.register("./sw.js").catch(() => {
    // Non-fatal in local/test contexts.
  });
}

// Initial boot
applyThemeAttribute();
applyListWidthStyle();
render();
void refreshThreads();
reconnectEvents();
