// Postbox Web PWA application bootstrap, split-pane workspace, and reactive view renderer.

import {
  COMMAND_TIMEOUT_MS,
  createApiClient,
  createSessionLoads,
  hunkStateFromAction,
  isTransientError,
  loadStoredToken,
  mergeActivityPage,
  normalizeArtifact,
  normalizePasswordStatus,
  saveStoredToken,
  untilAborted,
} from "./api.js";
import {
  buildPostAuthor,
  buildProfileAvatar,
  buildReactionBar,
  closeActiveReactionPicker,
  isSuppressedAuditEvent,
  normalizeActivityPayload,
  renderAgentsWorkspace,
  stripMarkdownPreview,
  tagProfileTrigger,
} from "./agents-view.js";
import { createAvatarNode } from "./avatars.js";
import { createProfilePhotos } from './profile-photos.js';
import { createForumDelivery, destination } from './forum-delivery.js';
import { createReceiptTracker } from './forum-receipts.js';
import { captureReading, finishReading, byTime, readingHistory, resumeAtLatest } from "./forum-reading.js";
import { isPostAddress, leavesPost, nextPostLink, parsePostHash, permitsRead, postHref, revealPost, validLinkId } from './post-links.js';
import { createCalmController } from "./calm.js";
import { reportRefusal, watchErrors } from "./client-errors.js";
import { animateEnter } from "./motion.js";
import { enterScreen, trackRows } from "./glide.js";
import { createPaletteController } from "./palette.js";
import { createProfilePopoverController } from "./profile-popover.js";
import {
  renderCardArtifact,
  renderDashboardArtifact,
  renderDiffArtifact,
  renderFormArtifact,
  renderGalleryArtifact,
  renderMarkdownArtifact,
  renderMarkdownFragment,
  renderMotionArtifact,
} from "./renderers.js";
import {
  isRequest,
  listedThreads,
  nextRequest,
  DEFAULT_LIST_WIDTH,
  MAIL_FILTERS,
  MAX_LIST_WIDTH,
  MIN_LIST_WIDTH,
  THEMES,
  acceptsTimeline,
  activeMailFilter,
  activeThreadOf,
  clampListWidth,
  createInitialState,
  formatDeliveryStatus,
  hasPinnedThread,
  heldThreadId,
  hasUnreadMail,
  createLiveRefresh,
  isBulkSelecting,
  isHumanViewer,
  isSignedOut,
  viewerChanged,
  mailFilterCounts,
  mailFilterOfThread,
  mapKeyToAction,
  parseDeepLinkLocation,
  parseHashDeepLink,
  mayActOn,
  advanceToken,
  hasArtifactQuery,
  isArtifactQueryKey,
  parseMailHash,
  pendingArtifactRead,
  reduce,
  senderOf,
  syncDisplayOf,
  timelineOf,
  viewportForWidth,
  visibleThreads,
} from "./state.js";
import { createPasswordSettings } from "./password-settings.js";
import { initPush, mountChannelPush, mountPushSettings } from "./push.js";
import { createListRetry, createReadOrder } from "./read-order.js";
import { createTopicChanges } from "./topic-changes.js";
import { createAttention } from "./attention.js";
import { bindReply, canReplyToThread, deliveryFor, dropDrafts, forgetStash, hasDrafts, holdDrafts, isStoredEditor, returnDrafts, settleReplies, stashDrafts, supersededLoad, unstashDrafts, workStatus } from "./decisions.js";
import { createKeyGuard, createScrollRest, guardScrollTaps } from "./tap-guard.js";
import {
  BUILTIN_THEMES,
  DEFAULT_FAMILY,
  compileTerminalTheme,
  THEME_PAIRS,
  BUILTIN_THEME_LICENSES,
  applyThemeTokens,
  loadCustomTheme,
  parseTerminalThemeText,
  resolveActiveTheme,
  saveCustomTheme,
} from "./themes.js";
import { createCommandHold, createUiVersionController, hasUnsavedFormDraft } from "./ui-version.js";
import { addressOf, isSearchAddress, isThreadAddress, mailAddress, viewOfAddress } from './addresses.js';
import { onDeadLayerEntry, onLayerEntry } from './layers.js';
import { createLibrary, transitionLibrary } from './library.js';
import { closeLightbox } from './lightbox.js';
import { closeOverlay, openMenu } from './overlay.js';
import { STAGE_ICONS, createStage, isFullKey, isStageArtifact } from './stage.js';
import { ICONS, icon } from './viewers.js';

const THEME_STORAGE_KEY = "postbox_theme";
const THEME_PRESET_STORAGE_KEY = "postbox_theme_preset";
const LIST_WIDTH_STORAGE_KEY = "postbox_list_width";
const ARTIFACTS_LAYOUT_STORAGE_KEY = "postbox_artifacts_layout";
const RESIZE_KEY_STEP = 24;

const MAIL_FILTER_LABELS = {
  inbox: "Inbox",
  artifacts: "Artifacts",
  snoozed: "Snoozed",
  all: "All",
  trash: "Trash",
};

const MAIL_FILTER_ICONS = {
  inbox: ["M3 11.5 5.2 4h9.6L17 11.5V16H3z", "M3 11.5h4l1.2 2h3.6l1.2-2h4"],
  artifacts: ICONS.model,
  snoozed: ["M16.8 10a6.8 6.8 0 1 1-13.6 0 6.8 6.8 0 0 1 13.6 0", "M10 6.2V10l2.4 1.6"],
  all: ["M3 5.5h14", "M3 10h14", "M3 14.5h14"],
  trash: ["M3.8 5.5h12.4", "M7.8 5.5v-2h4.4v2", "M5.2 5.5l.8 11h8l.8-11", "M8.4 8.6v5", "M11.6 8.6v5"],
};

const KIND_ICONS = {
  ...ICONS,
  form: ["M3.5 3.5h13v13h-13z", "M6.4 7.4l1 1 1.8-2", "M11.4 7.4h2.6", "M6.4 12.4l1 1 1.8-2", "M11.4 12.4h2.6"],
  html: ICONS.page,
  files: ICONS.folder,
  diff: ["M6.5 4v5", "M4 6.5h5", "M11 13.5h5", "M14.5 4 5.5 16"],
  gallery: ["M3.5 3.5H9V9H3.5z", "M11 3.5h5.5V9H11z", "M3.5 11H9v5.5H3.5z", "M11 11h5.5v5.5H11z"],
  dashboard: ["M3.5 16.5h13", "M5.5 13.5v-3", "M10 13.5V5", "M14.5 13.5V8"],
  card: ["M3 5h14v10H3z", "M5.8 8.4h5", "M5.8 11.4h8.4"],
  motion: ["M3 13c3-8 5 4 7-2s4-5 7-4"],
};

const EMPTY_FILTER_MESSAGES = {
  inbox: "Inbox is clear.",
  artifacts: "No artifacts yet.",
  snoozed: "No snoozed threads.",
  all: "No threads yet.",
  trash: "Trash is empty.",
};

const COMMAND_NOTICE_LABELS = {
  snooze: "Snoozed thread.",
};

function readStoredTheme() {
  try {
    const val = window.localStorage.getItem(THEME_STORAGE_KEY);
    return THEMES.includes(val) ? val : "system";
  } catch {
    return "system";
  }
}

function tryStorageWrite(key, value) {
  try {
    window.localStorage.setItem(key, value);
    return true;
  } catch (err) {
    console.warn(`Could not save ${key} preference:`, err?.name || err);
    return false;
  }
}

function writeStoredTheme(theme) {
  tryStorageWrite(THEME_STORAGE_KEY, theme);
}

function readStoredThemePreset() {
  try {
    const val = window.localStorage.getItem(THEME_PRESET_STORAGE_KEY);
    return typeof val === "string" && val.trim().length > 0 ? val.trim() : DEFAULT_FAMILY;
  } catch {
    return DEFAULT_FAMILY;
  }
}

function writeStoredThemePreset(presetId) {
  tryStorageWrite(THEME_PRESET_STORAGE_KEY, presetId);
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
  tryStorageWrite(LIST_WIDTH_STORAGE_KEY, String(clampListWidth(width)));
}

function isWideViewport() {
  return state.viewport === "split";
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

// Every render sets these on each row and control. A write of the same value still marks the node as changed.
function setAttr(node, name, value) {
  if (node.getAttribute(name) !== value) node.setAttribute(name, value);
}
function setHidden(node, hidden) {
  if (node.hidden !== hidden) node.hidden = hidden;
}

function setText(node, text) {
  if (!node) return;
  const str = String(text ?? "");
  if (node.textContent === str) return;
  if (node.childNodes.length === 1 && node.firstChild.nodeType === 3) {
    node.firstChild.nodeValue = str;
  } else {
    node.textContent = str;
  }
}

function lineIcon(d) {
  const ns = "http://www.w3.org/2000/svg";
  const svg = document.createElementNS(ns, "svg");
  svg.setAttribute("viewBox", "0 0 24 24");
  svg.setAttribute("width", "20");
  svg.setAttribute("height", "20");
  svg.setAttribute("aria-hidden", "true");
  const path = document.createElementNS(ns, "path");
  path.setAttribute('d', d);
  path.setAttribute('stroke-linecap', 'round');
  path.setAttribute("fill", "none");
  path.setAttribute("stroke", "currentColor");
  path.setAttribute("stroke-width", "1.5");
  path.setAttribute("stroke-linejoin", "round");
  svg.append(path);
  return svg;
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
const forumDelivery = demoMode ? null : createForumDelivery();
const darkMedia = window.matchMedia("(prefers-color-scheme: dark)");

/** The part of a notice that an update must not take away: a new error, or the button that takes a Trash back. */
const resultOf = ({ tag, undo }) =>
  tag === "Error" ? "Error" : undo?.kind === "restore_threads" ? "Undo" : "Nothing";

const commandHold = createCommandHold({
  // A change of the notice comes from inside `dispatch`, which must end before the notice of an update.
  onFree: () => queueMicrotask(() => uiVersion.flushPendingIfIdle()),
});

/** Text that a reload would lose. The draft of a request that closed does not count. */
function keepsUnsentText() {
  const { threads, trashedThreads, view } = state;
  return hasDrafts({ threads, trashedThreads, view, listLoaded: threadsLoadedOnce }) ||
    hasUnsavedFormDraft(document, isStoredEditor);
}

const uiVersion = createUiVersionController({
  demoMode,
  isBusy: () => commandHold.isHeld(),
  // A reload would drop a held link, after which the default row can be read.
  // While any link is active (pending, held, opened or a linked post) the update
  // waits: a list change after the reload starts could end the link on this page.
  // It also waits while the page cannot save its navigation state for the reload, and
  // while it shows a new token, which the hub gives one time only.
  hasDraft: () => keepsUnsentText() || mintedSecret !== null ||
    state.linkHold.tag !== 'None' || postLink.tag !== 'Idle' || !navigationSaved,
  reload: () => {
    saveNavigationState({ force: true });
    if (!navigationSaved) return uiVersion.cancelReload();
    window.postboxReloadPending = true;
    // A reload that has not replaced this page after 20 s failed (aborted, empty), or
    // is slow: a later update may start again. Its request can still run, so a state
    // that cannot be saved still stops it (postboxReloadPending stays set).
    setTimeout(() => {
      if (window.postboxReloadPending) uiVersion.cancelReload();
    }, RELOAD_STALL_MS);
    window.location.reload();
  },
  onUpdatePending: () => {
    if (commandHold.keepsUndo()) return false;
    dispatch({
      type: "NOTICE_INFO",
      text: "A newer Postbox UI is ready.",
      undo: { kind: "reload_ui" },
    });
    return true;
  },
});

const api = createApiClient({
  demoMode,
  onServerUiVersion: (ver) => uiVersion.observeServerVersion(ver),
  onSessionEnded: () => dispatch({ type: "SYNC_AUTH_REQUIRED" }),
  onRefusal: reportRefusal,
  clearToken() {
    saveStoredToken("");
    redrawSessionToken();
    dispatch({ type: "NOTICE_INFO", text: "Token refused." });
  },
});
if (!demoMode) watchErrors();
const forumReceipts = demoMode ? null : createReceiptTracker(api);
const profilePhotos = demoMode ? null : createProfilePhotos(api);
const keyGuard = createKeyGuard();

let state = createInitialState({
  mailFilter: parseMailHash(window.location.hash),
  viewportWidth: window.innerWidth,
  theme: readStoredTheme(),
  themePreset: readStoredThemePreset(),
  customTheme: loadCustomTheme(),
  listWidth: readStoredListWidth(),
  demoMode,
});
// The page this one replaced held a link (first-paint.js reload target): stay held.
if (window.postboxStartHeld) state = reduce(state, { type: 'LINK_FAILED' });

const artifactLoadsInFlight = createSessionLoads(() => api.trackSession());
const messagesLoadedFor = new Set();
const messagesFailedFor = new Set();
function resetThreadLoads() {
  artifactLoadsInFlight.reset();
  messagesLoadedFor.clear();
  messagesFailedFor.clear();
  staleTimelines.clear();
  allTimelinesStale = false;
  olderRevision = null;
}
let highlightAgentTimer = null;
const POST_UNAVAILABLE = 'Post unavailable.';
let postLink = { tag: 'Idle' };
// The router's last history entry (see routeLocation). Each routed entry gets a key
// in history.state, so two entries with one address stay distinct. The HTML full
// view entry copies the state (and the key), so its Back routes nothing. Replacing
// the address in place keeps the key and the record current.
const ENTRY_KEY = 'postboxEntry';
let entryCount = 0;
let routed = { href: '', key: null, index: null };
const entryIndex = () => window.navigation?.currentEntry?.index ?? null;
let routeSeq = 0;
let linkNotice = null;
function stateObjectOf(value) {
  return value && typeof value === 'object' ? value : {};
}
function currentEntryKey() {
  return window.history.state?.[ENTRY_KEY] ?? null;
}
const newEntryKey = () => [Date.now(), ++entryCount, Math.random().toString(36).slice(2, 8)].join('.');
/** The address of the entry that the app was on, for a new entry that a link in the page put above it. */
function entryBelow() {
  if (!routed.href || routed.href === window.location.href) return {};
  const url = new URL(routed.href);
  return hasArtifactQuery(url.search) ? {} : { postboxFrom: url.hash };
}
function markRouted() {
  let key = currentEntryKey();
  if (key == null) {
    key = newEntryKey();
    try {
      window.history.replaceState({ ...entryBelow(), ...stateObjectOf(window.history.state), [ENTRY_KEY]: key }, '');
    } catch (error) {
      console.warn('Could not mark the history entry.', error.name);
      key = null;
    }
  }
  routed = { href: window.location.href, key: currentEntryKey() ?? key, index: entryIndex() };
}
function isRoutedEntry() {
  return window.location.href === routed.href && currentEntryKey() === routed.key;
}
function replaceAddress(stateObject, url) {
  const key = currentEntryKey();
  window.history.replaceState(key == null ? stateObject : { ...stateObjectOf(stateObject), [ENTRY_KEY]: key }, '', url);
  routed = { href: window.location.href, key: currentEntryKey(), index: entryIndex() };
  saveNavigationState();
}

// A reload request carries the address of the moment it started. Keep the current
// address and a held link saved, so that a reload of this page (an update, Retry, the
// browser) starts where the reader is (first-paint.js). If the state cannot be saved,
// automatic updates wait (hasDraft), and a reload in flight stops.
const RELOAD_STALL_MS = 20_000;
let navigationSaved = true;
let savedNavigation = '';
let hiddenAt = 0;
function saveNavigationState({ force = false, leaving = false } = {}) {
  if (demoMode) return;
  const target = {
    href: window.location.href, held: state.linkHold.tag === 'Held',
    notice: Number(window.postboxNoticeAt) || 0, hidden: hiddenAt,
  };
  const key = `${target.held} ${target.notice} ${target.hidden} ${target.href}`;
  if (!force && navigationSaved && key === savedNavigation) return;
  savedNavigation = key;
  navigationSaved = uiVersion.saveNavigation(target);
  if (!navigationSaved && !leaving && window.postboxReloadPending) {
    window.postboxReloadPending = false;
    window.stop();
    uiVersion.cancelReload();
  }
}
window.postboxRouter = true;
window.addEventListener('postbox-notice', () => saveNavigationState());
// The page that replaces this one compares this time with the start of its own load.
/** The channels are a page of their own. The texts that the reader did not send go there and come back. */
function inTab(run) {
  if (demoMode) return false;
  try { run(window.sessionStorage); return true; } catch (err) { console.warn('The unsent texts did not move:', err?.name); return false; }
}
/** The texts of the page before are back, when the reader is their writer. */
function takeDrafts() {
  if (!returnDrafts(writer => !viewerChanged(writer, state.viewer), forumDelivery?.restore)) return false;
  settleReplies(state.threads, state.viewer?.handle, forumDelivery?.came);
  clearEditors();
  return true;
}
let textsMoved = false;
inTab(unstashDrafts);
window.addEventListener('pagehide', () => {
  hiddenAt = Date.now();
  saveNavigationState({ leaving: true });
  textsMoved = inTab(storage => stashDrafts(state.viewer, storage, forumDelivery?.recipient));
});
window.addEventListener('pageshow', event => {
  if (!event.persisted) return;
  // The browser kept this page, and the texts went on to the next one. That page can have changed or sent them.
  // The recipients that this page knew are old too.
  const old = textsMoved && hasDrafts();
  if (textsMoved) forumDelivery?.clear();
  if (old) { dropDrafts(); clearEditors(); }
  inTab(unstashDrafts);
  takeDrafts();
  if (textsMoved) render();
  hiddenAt = 0;
  saveNavigationState();
  if (!window.postboxReloadPending) return;
  window.postboxReloadPending = false;
  uiVersion.cancelReload();
});
markRouted();
let pendingDeepLink = parseDeepLink();
let deepLinkInFlight = null;
let artifactLoadSeq = 0;
let unsubscribeEvents = null;
let standaloneFormSubmitsInFlight = new Set();

const USER_NAV_ACTIONS = new Set([
  "NAVIGATE_MAIL",
  "NAVIGATE_BUCKET",
  "OPEN_AGENTS",
  "OPEN_PEERS",
  "OPEN_SEARCH",
  "OPEN_SETTINGS",
  "OPEN_LIBRARY",
  "OPEN_THREAD",
  "SELECT_THREAD",
  "MOVE_SELECTION",
  "SELECT_AGENT_CONVERSATION",
]);

function parseDeepLink() {
  if (isPostAddress(window.location.hash)) {
    // Treat a malformed address like a missing post, not a request for the first row.
    postLink = nextPostLink(postLink, { type: 'VISIT', target: parsePostHash(window.location.hash) });
    return null;
  }
  const link = parseDeepLinkLocation(window.location.search, window.location.hash);
  if (!link && hasArtifactQuery(window.location.search)) return { kind: 'malformed' };
  // Back, Forward and a reload open the thread in the list that was open.
  return link?.kind === 'thread' ? { ...link, filter: stateObjectOf(window.history.state).postboxFilter } : link;
}

// Bound is an opened link: reads and commands may act on its own thread.
function unresolvedLink() {
  return state.linkHold.tag === 'Held' || state.linkHold.tag === 'Target';
}

// ---- the address follows from the view (addresses.js)
// A move by the reader adds a history entry. A change that the app makes by itself, such as the next
// row after a thread left the list, replaces the entry. Each entry holds the list that was open
// (postboxFilter) and the address of the entry below it (postboxFrom), when this app made it.
const SAME_ENTRY_ACTIONS = new Set(['SEARCH_SUBMITTED', 'SEARCH_QUERY_CHANGED']);
const RETURN_TICK_MS = 250;
const RETURN_TICKS = 8;
const LATE_ADDRESS_MS = 2000;
const STEP_OVER_MS = 500;
const detailScroll = new Map(); // entry key: scroll position of the reader
let returning = null; // The app goes one entry back by itself, so that step routes nothing.
let delayedMove = null; // A move that waits until the browser is on the entry of the app again.
let pressedBack = 0; // The reader pressed Back in the app, and the browser is on its way.
let lateAddress = null; // The browser refused a change of the address.
let steppingOver = null; // { from, forward, timer } while the app leaves the entry of a full screen that closed before.

const addressNow = () => (hasArtifactQuery(window.location.search) ? null : window.location.hash);
function urlOf(address) {
  const url = new URL(window.location.href);
  deleteArtifactQuery(url);
  url.hash = address;
  return url;
}

/** The place of the reader in an entry, so that Back shows the same lines again. */
let wantedScroll = null;
const SCROLL_WAIT_MS = 3000;
function keepScroll() {
  if (routed.key && dom.detailPane && !dom.detailPane.hidden) detailScroll.set(routed.key, dom.detailPane.scrollTop);
}
function wantScroll() {
  const top = detailScroll.get(routed.key) || 0;
  wantedScroll = top > 0 ? { key: routed.key, top, until: performance.now() + SCROLL_WAIT_MS } : null;
}
function restoreScroll() {
  if (!wantedScroll) return;
  if (wantedScroll.key !== routed.key || performance.now() > wantedScroll.until) return void (wantedScroll = null);
  const pane = dom.detailPane;
  // The posts of a thread can arrive after its frame.
  if (state.view.tag === 'Artifact' && state.view.phase !== 'Ready' || pane.scrollHeight - pane.clientHeight < wantedScroll.top - 1) return;
  pane.scrollTop = wantedScroll.top;
  wantedScroll = null;
}
for (const type of ['wheel', 'touchstart', 'pointerdown', 'keydown']) window.addEventListener(type, () => { wantedScroll = null; }, { capture: true, passive: true });

const VIEW_NAMES = { Agents: 'Agents', Library: 'Artifacts', Search: 'Search', Settings: 'Settings' };
/** The browser shows this name in its tab, in its history, and on a long press of its Back button. */
function titleOfView() {
  const { view } = state;
  if (isSignedOut(state)) return 'Postbox';
  const thread = view.tag === 'Thread' || isThreadAddress(addressOf(state)) ? activeThreadOf(state) : null;
  const name = thread?.title || (view.tag === 'Artifact' ? view.artifact?.title : null) || VIEW_NAMES[view.tag] || MAIL_FILTER_LABELS[activeMailFilter(state)];
  return name ? `${name} · Postbox` : 'Postbox';
}

function syncAddress(action, moved) {
  if (action.fromHistory || action.linkVisit || action.postVisit || state.sync.tag === 'AuthRequired') return;
  if (returning || onLayerEntry()) {
    delayedMove = { action, moved: moved || Boolean(delayedMove?.moved) };
    return;
  }
  const address = addressOf(state);
  const now = addressNow();
  // Text after # that is no address of this app is not ours to change.
  if (!moved && now && !viewOfAddress(now) && !isPostAddress(now) && !parseHashDeepLink(now)) return;
  const { postboxFrom: from, postboxFilter: filter, postboxLayers: layers } = stateObjectOf(window.history.state);
  try {
    if (address === now) {
      if (filter !== state.lastMailFilter) replaceAddress({ ...stateObjectOf(window.history.state), postboxFilter: state.lastMailFilter }, window.location.href);
      return;
    }
    const goesUp = !moved || action.type === 'CLOSE_OR_BACK';
    if (goesUp && from === address && !layers?.length) {
      // A busy page learns late that the step is done, so count turns of the page, not only time.
      let ticks = 0;
      returning = window.setInterval(() => { if ((ticks += 1) >= RETURN_TICKS) giveUpReturn(); }, RETURN_TICK_MS);
      window.history.back();
      return;
    }
    const sameEntry = !moved || SAME_ENTRY_ACTIONS.has(action.type) && isSearchAddress(now) ||
      // Rows that the reader passes with j and k share one entry.
      action.type === 'MOVE_SELECTION' && isThreadAddress(now) || action.sameEntry;
    if (sameEntry) return replaceAddress({ ...stateObjectOf(window.history.state), postboxFilter: state.lastMailFilter }, urlOf(address));
    const key = newEntryKey();
    keepScroll();
    window.history.pushState({ [ENTRY_KEY]: key, postboxFilter: state.lastMailFilter, postboxFrom: now }, '', urlOf(address));
    routed = { href: window.location.href, key, index: entryIndex() };
    saveNavigationState();
  } catch (error) {
    // Safari refuses more than 100 changes in 10 seconds. The view is right, only its address is late.
    console.warn('Could not save the address of this view.', error.name);
    // The next address that the reader opens (routeLocation) ends this wait.
    lateAddress ??= window.setTimeout(() => {
      lateAddress = null;
      if (!linkIsOnItsWay()) syncAddress({ type: 'ADDRESS_LATE' }, false);
    }, LATE_ADDRESS_MS);
  }
}

const linkIsOnItsWay = () => Boolean(pendingDeepLink) || postLink.tag !== 'Idle';
/** A link that waits or failed keeps its address until the reader goes somewhere else. */
const linkIsGone = () => !linkIsOnItsWay() && state.linkHold.tag === 'None';

// The browser is on the entry of the app again: write the move that waited.
function endReturn() {
  window.clearInterval(returning);
  returning = null;
  markRouted();
  settleAddress();
}
// The step back never came. The entry of the old view then gets the address of the view on screen: a
// new entry above it would lead back to a view that is gone.
function giveUpReturn() {
  window.clearInterval(returning);
  returning = delayedMove = null;
  try {
    replaceAddress({ ...stateObjectOf(window.history.state), postboxFilter: state.lastMailFilter }, urlOf(addressOf(state)));
  } catch (error) {
    console.warn('Could not save the address of this view.', error.name);
  }
}
function settleAddress() {
  const move = delayedMove;
  delayedMove = null;
  if (move) syncAddress(move.action, move.moved);
}

/** The name of the place under an open thread or file, or null if a link opened it first. */
function placeBelow() {
  if (state.view.tag !== 'Thread' && state.view.tag !== 'Artifact' || onLayerEntry()) return null;
  const { postboxFrom: from } = stateObjectOf(window.history.state);
  if (from == null) return null;
  const below = viewOfAddress(from);
  if (below) return VIEW_NAMES[below.tag] || MAIL_FILTER_LABELS[below.filter];
  return isPostAddress(from) || parseHashDeepLink(from) ? 'Back' : null;
}
const nameOfBack = () => placeBelow() || MAIL_FILTER_LABELS[state.lastMailFilter] || 'Mail';
/** The Back button of the app and Escape are the same step as Back in the browser. */
function goBack() {
  const covered = state.palette.tag === 'Open' || state.drawerOpen;
  if (!covered && performance.now() < pressedBack) return;
  if (!covered && !returning && placeBelow()) {
    pressedBack = performance.now() + RETURN_TICK_MS * RETURN_TICKS;
    window.history.back();
  } else dispatch({ type: 'CLOSE_OR_BACK' });
}

function clearQueryDeepLinkFromUrl(replacementHash) {
  try {
    const url = new URL(window.location.href);
    if (!deleteArtifactQuery(url)) return;
    if (replacementHash) url.hash = replacementHash;
    replaceAddress(window.history.state, url);
  } catch (error) {
    console.warn('Could not update the artifact URL.', error.name);
  }
}

// Removes the artifact link and any broken form of its key; true when one was there.
function deleteArtifactQuery(url) {
  const keys = [...new Set(url.searchParams.keys())].filter(isArtifactQueryKey);
  keys.forEach(key => url.searchParams.delete(key));
  return keys.length > 0;
}

function clearConsumedDeepLinkFromUrl() {
  try {
    const url = new URL(window.location.href);
    let changed = deleteArtifactQuery(url);
    if (isPostAddress(url.hash) || parseHashDeepLink(url.hash)) {
      url.hash = addressOf(state);
      changed = true;
    }
    if (changed && window.history && typeof window.history.replaceState === "function") {
      const nextSearch = url.searchParams.toString();
      const nextUrl = `${url.pathname}${nextSearch ? `?${nextSearch}` : ""}${url.hash}`;
      replaceAddress(window.history.state, nextUrl);
    }
  } catch (error) {
    console.warn('Could not clear the navigation URL.', error.name);
  }
}

// When the reader's own Trash or Snooze result ends a post visit, its thread keeps the
// visit's read limit until the shown thread changes or the reader chooses it again
// (dispatch clears readLimit). Explicit moves (catch-up, scroll to the end) set none.
let readLimit = null;
function leavePost(clearUrl = true, keepReadLimit = false) {
  if (postLink.tag === 'Idle') return;
  if (keepReadLimit) readLimit = postLink.target?.threadId ?? null;
  postLink = nextPostLink(postLink, { type: 'LEAVE' });
  mountedDetail?.stream.querySelector('.linked-post')?.classList.remove('linked-post');
  if (clearUrl) clearConsumedDeepLinkFromUrl();
}

function missingPost(target) {
  if (postLink.target !== target || postLink.tag === 'Missing') return;
  // The reader's own accepted Trash from this visit explains the loss: end the visit
  // quietly, so the choice stays and triage keeps advancing. A pending Trash decides
  // when it finishes (readerActed).
  if (acceptedExplains(target, 'trash')) return leavePost(true, true);
  if (pendingExplains(target, 'trash')) return void deferredPostEffects.set(target, { effect: 'trash', serial: state.chosenSerial ?? 0 });
  postLink = nextPostLink(postLink, { type: 'MISSING', target });
  failDeepLink(POST_UNAVAILABLE);
}

function syncLinkedPost(thread, resizing = false) {
  const { tag, target } = postLink;
  if (tag !== 'Opening' && tag !== 'Linked') return;
  if (!mountedDetail || mountedDetail.threadId !== target.threadId || thread?.id !== target.threadId) return;
  const article = mountedDetail.streamItemMap.get(`msg:${target.messageId}`);
  if (tag === 'Linked' && article?.classList.contains('linked-post')) {
    if (resizing) article.scrollIntoView({ block: 'start', behavior: 'instant' });
    return;
  }
  if (!demoMode && !messagesLoadedFor.has(target.threadId)) return;
  if (!article || mountedDetail.isTrashed) return missingPost(target);
  postLink = nextPostLink(postLink, { type: 'REVEAL', target });
  toggleDiscussion(true);
  revealPost(article);
  if (tag === 'Opening') dispatch({ type: 'LINK_OPENED' });
  // The post can already be in place, so the reveal may fire no scroll event.
  queueMicrotask(markVisibleDiscussionRead);
}

function openLinkedThread(thread, filter) {
  dispatch({ type: 'OPEN_THREAD', id: thread.id, linkVisit: true, filter });
  if (activeThreadOf(state)?.id !== thread.id) return failDeepLink('Thread not found. It may have been deleted.');
  dispatch({ type: 'LINK_OPENED' });
}

async function resolveThreadById(tid) {
  let thread =
    state.threads.find((t) => t.id === tid) ||
    state.trashedThreads.find((t) => t.id === tid) ||
    null;
  if (thread) return thread;
  try {
    const fetched = await api.getThread(tid);
    if (fetched?.id === tid) {
      dispatch({ type: "THREAD_UPSERT", thread: fetched });
      return fetched;
    }
  } catch (err) {
    if (err?.status !== 404) throw err;
  }
  try {
    const trash = await api.listTrash();
    const trashedList = Array.isArray(trash?.threads) ? trash.threads : [];
    if (trashedList.length > 0) {
      dispatch({ type: "TRASH_LOADED", threads: trashedList });
    }
    return trashedList.find((t) => t.id === tid) || null;
  } catch (err) {
    // Only a session that may not read the Trash answers for it. Any other error says nothing about the thread.
    if (err?.status !== 403) throw err;
    return null;
  }
}

function describeDeepLinkError(kind, err) {
  const label = kind === "thread" ? "Thread" : "Artifact";
  if (err?.status === 404) {
    return `${label} not found. It may have been deleted.`;
  }
  if (err?.status === 403) {
    return `You do not have permission to view this ${label.toLowerCase()}.`;
  }
  if (isTransientError(err)) {
    return `Could not open this ${label.toLowerCase()}. The hub did not answer.`;
  }
  return err?.message || `Unable to open this ${label.toLowerCase()}.`;
}

// A lost connection or a hub that restarts does not end a link. The link tries again after these waits, and
// after each list that loads. Without a live connection it stays, so it opens when the connection is back.
const LINK_RETRY_MS = [600, 1800];
let linkTries = { target: null, count: 0 };
function linkFailed(target, err) {
  if (!isTransientError(err)) return failDeepLink(describeDeepLinkError(target.kind, err));
  const count = linkTries.target === target ? linkTries.count : 0;
  if (count >= LINK_RETRY_MS.length && state.sync.tag === 'Live') {
    return failDeepLink(describeDeepLinkError(target.kind, err));
  }
  pendingDeepLink = target;
  linkTries = { target, count: count + 1 };
  if (count >= LINK_RETRY_MS.length) return;
  window.setTimeout(() => {
    if (pendingDeepLink === target) void applyPendingDeepLink();
  }, LINK_RETRY_MS[count]);
}

async function applyPendingDeepLink() {
  if (!pendingDeepLink || state.sync.tag === "AuthRequired") return;
  const target = pendingDeepLink;
  // Back can revisit the same URL while its earlier request is still in flight.
  if (deepLinkInFlight === target) return;
  deepLinkInFlight = target;
  const visit = state.linkHold;

  try {
    if (target.kind === 'malformed') return failDeepLink('Invalid link.');
    if (target.kind === "thread") {
      let thread = null;
      try {
        thread = await resolveThreadById(target.id);
      } catch (err) {
        if (pendingDeepLink !== target) return;
        linkFailed(target, err);
        return;
      }
      if (pendingDeepLink !== target) return;
      if (!thread) {
        failDeepLink("Thread not found. It may have been deleted.");
        return;
      }
      pendingDeepLink = null;
      openLinkedThread(thread, target.filter);
      return;
    }

    if (target.kind === "artifact") {
      // Back must fire hashchange for /a/ redirects even while this fetch is pending.
      if (!window.location.hash) clearQueryDeepLinkFromUrl(`#/artifact/${target.id}`);
      let raw;
      try {
        raw = await api.getArtifact(target.id);
      } catch (err) {
        if (pendingDeepLink !== target) return;
        linkFailed(target, err);
        return;
      }
      if (pendingDeepLink !== target) return;
      if ((raw?.artifact ?? raw)?.id !== target.id) {
        failDeepLink("Artifact not found. It may have been deleted.");
        return;
      }

      const requestId = ++artifactLoadSeq;
      pendingDeepLink = null;
      dispatch({ type: "OPEN_ARTIFACT", id: target.id, requestId });
      const currentVisit = () => state.view.tag === "Artifact" && state.view.requestId === requestId &&
        state.linkHold === visit;
      try {
        const normalized = await hydrateNormalizedArtifact(raw);
        if (normalized?.thread_id) await firstList();
        if (!currentVisit()) return;
        if (normalized?.id !== target.id) return failDeepLink('Artifact content is unavailable.');
        // A summary can change during hydration. Use the thread reader only if it can show
        // this exact attachment now. Never replace a newer attachment in the shared cache.
        const matches = thread => thread.id === normalized.thread_id && thread.artifact_id === target.id &&
          (thread.artifact_rev == null || thread.artifact_rev === normalized.artifact_rev) &&
          (thread.artifact_server_rev == null || thread.artifact_server_rev === normalized.server_rev);
        const inList = [...state.threads, ...state.trashedThreads].find(thread => thread.id === normalized.thread_id);
        // An agent often gives the link of a file before the list has its thread.
        const parent = inList ?? (normalized.thread_id ? await resolveThreadById(normalized.thread_id) : null);
        if (!currentVisit()) return;
        if (parent && matches(parent)) {
          if (parent.artifact?.id !== target.id) {
            dispatch({ type: "THREAD_UPSERT", thread: { ...parent, artifact: normalized } });
          }
          openLinkedThread(parent);
          return;
        }
        dispatch({ type: "ARTIFACT_LOADED", id: target.id, requestId, artifact: normalized });
        dispatch({ type: 'LINK_OPENED' });
      } catch (err) {
        if (!currentVisit()) return;
        linkFailed(target, err);
      }
    }
  } finally {
    if (deepLinkInFlight === target) deepLinkInFlight = null;
  }
}
let pendingPurgeId = null;
let mintedSecret = null;
let lastDetailSig = null;
let lastRenderedDetailThreadId = null;
let lastNoticeSig = "";
const listReads = createReadOrder();
const listRetry = createListRetry({ run: () => void refreshThreads({ live: true }) });
const topicChanges = createTopicChanges();
const trashReads = createReadOrder();
const peerReads = createReadOrder();
// The stream and conversation list share the same pages and refresh order.
let activityList = { tag: 'Idle' };
let activityPage = null;
const viewerReads = createReadOrder();
const passwordReads = createReadOrder();
const passwordSettings = createPasswordSettings({
  api,
  onChanged(status) {
    passwordReads.discard();
    dispatch({ type: "PASSWORD_STATUS_UPDATED", ...status });
    dispatch({ type: "NOTICE_CLEAR" });
    void refreshPasswordStatus();
  },
  onRefused: () => void refreshPasswordStatus(),
});
// A new list waits for these answers, because it would replace their forms. Each session has its own set.
let formSubmitsInFlight = new Set();
const liveRefresh = createLiveRefresh({ isSubmitting: () => formSubmitsInFlight.size > 0, run: runLiveRefresh });
let threadsLoadedOnce = false;
const listWaiters = [];
const FIRST_LIST_LIMIT_MS = 800;
/** Gives the first list a short time. Without it, a link cannot know that its thread is in Mail. */
const firstList = () => threadsLoadedOnce ? null : new Promise(done => {
  listWaiters.push(done);
  window.setTimeout(done, FIRST_LIST_LIMIT_MS);
});
const RESUME_DEBOUNCE_MS = 1500;
// Past this, a returning page reloads its lists even when the stream looks healthy.
const RESUME_REFRESH_AFTER_MS = 3000;
const scrollMemory = new Map();
let pendingScrollRestore = null;

const NO_ADMIN_DATA = Object.freeze({
  tag: "Idle",
  devices: [],
  devicesUnsupported: false,
  devicesError: null,
  tokens: [],
  tokensError: null,
  status: null,
  statusUnsupported: false,
});
let adminState = NO_ADMIN_DATA;
let adminReadSequence = 0;
// The devices and tokens with a command that runs. Each session has its own set.
let adminCommands = new Set();

let readMarkedFor = new Set();

const dom = {
  mainColumn: document.querySelector(".main-column"),
  sidebar: document.getElementById("sidebar"),
  sidebarFoot: document.getElementById("sidebar-foot"),
  backdrop: document.getElementById("drawer-backdrop"),
  mobileBackBtn: document.getElementById("mobile-back-btn"),
  mobileBackLabel: document.getElementById("mobile-back-label"),
  menuBtn: document.getElementById("menu-btn"),
  drawerCloseBtn: document.getElementById("drawer-close-btn"),
  mailNavBtn: document.getElementById("nav-mail-btn"),
  mailNavBadge: document.getElementById("nav-mail-badge"),
  agentsNavBtn: document.getElementById("nav-agents-btn"),
  agentsNavBadge: document.getElementById("nav-agents-badge"),
  settingsNavBtn: document.getElementById("nav-settings-btn"),
  mobileTabBar: document.getElementById("mobile-tab-bar"),
  mobileTabMailBadge: document.getElementById("mobile-tab-mail-badge"),
  mobileTabArtifactsBadge: document.getElementById("mobile-tab-artifacts-badge"),
  mailNavSlot: document.getElementById("mail-nav-slot"),
  sidebarSearch: document.getElementById("sidebar-search"),
  topbarRight: document.getElementById("topbar-right"),
  mobileTabAgentsBadge: document.getElementById("mobile-tab-agents-badge"),

  markArtifactsRead: document.getElementById('mark-artifacts-read'),
  headerPaletteBtn: document.getElementById("header-palette-btn"),
  headerSearchBtn: document.getElementById("header-search-btn"),
  syncBadge: document.getElementById("sync-status"),
  mobileSyncPill: document.getElementById("mobile-sync-pill"),
  pageTitle: document.getElementById("page-title"),
  toZeroCounter: document.getElementById("to-zero-counter"),
  noticeBar: document.getElementById("notice-bar"),
  listHeader: document.getElementById("list-header"),
  mailFilterBar: document.getElementById("mail-filter-bar"),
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

function currentResolvedTheme() {
  return resolveActiveTheme({
    mode: state.theme,
    presetId: state.themePreset,
    customScheme: state.customTheme,
    systemPrefersDark: darkMedia.matches,
  });
}

function isDarkActive() {
  return currentResolvedTheme().appearance === "dark";
}

function applyThemeAttribute() {
  let resolved;
  try {
    resolved = currentResolvedTheme();
    document.documentElement.dataset.theme = state.theme;
    applyThemeTokens(document.documentElement, resolved.compiled);
  } catch {
    resolved = resolveActiveTheme({
      mode: "system",
      presetId: DEFAULT_FAMILY,
      customScheme: null,
      systemPrefersDark: darkMedia.matches,
    });
    document.documentElement.dataset.theme = "system";
    applyThemeTokens(document.documentElement, resolved.compiled);
  }
  for (const metaTheme of document.querySelectorAll('meta[name="theme-color"]')) {
    metaTheme.setAttribute("content", resolved.compiled["--bg"]);
  }
}

function listWidthLimit() {
  const percent = parseFloat(getComputedStyle(dom.mainColumn).getPropertyValue("--list-cap"));
  if (!Number.isFinite(percent)) return MAX_LIST_WIDTH;
  return clampListWidth(dom.mainColumn.getBoundingClientRect().width * percent / 100);
}

function applyListWidthStyle(width = state.listWidth, limit = listWidthLimit()) {
  // Keep the saved preference when the grid temporarily caps the list.
  dom.mainColumn.style.setProperty("--list-w", `${width}px`);
  dom.paneResizer.setAttribute("aria-valuemax", String(limit));
  dom.paneResizer.setAttribute("aria-valuenow", String(Math.min(width, limit)));
}

const attention = createAttention();

// The count must match the "Needs you" rows. Before the first list it stays plain.
function syncAttention(reconcile = false) {
  if (isSignedOut(state)) attention.update(null, { reconcile });
  else if (threadsLoadedOnce) attention.update(listedThreads(state).filter(isRequest).length, { reconcile });
}

const calm = createCalmController({
  dispatch: (action) => dispatch(action),
  isDark: isDarkActive,
  paintingBaseUrl: "/paintings",
  demoMode,
  getToken: loadStoredToken,
  withSession: api.withSession,
});

const profilePopover = createProfilePopoverController({
  getSessionHistory: demoMode ? null : api.getSessionHistory,
  getPeerByHandle: (handle) =>
    (state.peers || []).find(
      (p) => p && (p.handle === handle || p.address === handle || (!p.handle && p.name === handle)),
    ) || null,
  getOwnerSummary: () => {
    const counts = mailFilterCounts(listedThreads(state), state.trashedThreads);
    const connectedAgents = (state.peers || []).filter(
      (p) => p && String(p.status || "").toLowerCase() === "online",
    ).length;
    return {
      handle: state.viewer?.handle || "owner",
      authMode: demoMode ? "demo" : loadStoredToken() ? "bearer" : "cookie",
      inboxCount: counts.inbox,
      connectedAgents,
    };
  },
  getLeasesForHandle: (handle, peer) => {
    if (typeof peer?.active_leases === "number") return peer.active_leases;
    let count = 0;
    for (const t of state.threads || []) {
      if (!t || t.trashed_at != null) continue;
      if (
        t.record?.state?.phase === "working" &&
        (t.owner_handle === handle || t.record?.state?.owner === handle)
      ) {
        count += 1;
      }
    }
    return count;
  },
  createAvatarNode,
});

function ensureSidebarOwnerButton() {
  if (!dom.settingsNavBtn) return null;
  let ownerBtn = document.getElementById("sidebar-owner-btn");
  if (ownerBtn) return ownerBtn;
  const navBottom = dom.settingsNavBtn.parentElement;
  if (!navBottom) return null;
  const row = el("div", "nav-bottom-row");
  navBottom.insertBefore(row, dom.settingsNavBtn);
  row.append(dom.settingsNavBtn);

  ownerBtn = el("button", "sidebar-owner-btn");
  ownerBtn.id = "sidebar-owner-btn";
  ownerBtn.type = "button";
  row.append(ownerBtn);
  return ownerBtn;
}

// The timeline can open before /api/me. Reserve the profile slot without
// guessing an identity, then patch just the button, not the focused editor.
function syncViewerProfile(button, size) {
  if (!button) return;
  const { handle, via } = state.viewer ?? {};
  if (!handle || !via) {
    button.disabled = true;
    button.setAttribute('aria-label', 'Profile');
    delete button.dataset.profileHandle;
    delete button.dataset.profileVia;
    button.replaceChildren();
    return;
  }
  if (button.dataset.profileHandle === handle && button.dataset.profileVia === via) return;
  button.disabled = false;
  tagProfileTrigger(button, handle, via);
  button.setAttribute('aria-label', `${handle} profile`);
  button.replaceChildren(createAvatarNode(handle, via, size));
}

function buildPaletteCommands() {
  const cmds = [];
  for (const filter of MAIL_FILTERS) {
    cmds.push({
      id: `mail-${filter}`,
      group: "Mail",
      title: MAIL_FILTER_LABELS[filter],
      keywords: `mail filter queue ${filter}`,
      run: () => dispatch({ type: "NAVIGATE_MAIL", filter }),
    });
  }
  cmds.push({
    id: "view-agents",
    group: "Agents",
    title: "Agents",
    subtitle: "Conversations, active threads, and fleet",
    keywords: "agents fleet peers activity conversations",
    run: () => dispatch({ type: "OPEN_AGENTS" }),
  });

  // A checked set owns the action even when the keyboard cursor is elsewhere.
  const bulk = isBulkSelecting(state);
  const active = activeThreadOf(state);
  const ids = bulk ? [...state.selectedIds] : active && active.trashed_at == null ? [active.id] : [];
  if (!unresolvedLink() && ids.length) {
    const key = JSON.stringify([bulk, ...ids]);
    const subtitle = ids.length > 1 ? ids.length + ' selected threads' : state.threads.find(t => t.id === ids[0])?.title;
    cmds.push(
      {
        id: 'act-snooze-' + key,
        group: "Actions",
        title: "Snooze",
        subtitle,
        shortcut: "s",
        keywords: "later defer",
        run: () => {
          if (unresolvedLink()) return;
          if (bulk) void runBulkCommand(ids, 'snooze');
          else void runThreadCommand(ids[0], 'snooze');
        },
      },
      {
        id: 'act-trash-' + key,
        group: "Actions",
        title: "Move to Trash",
        subtitle,
        shortcut: "Del",
        keywords: "delete remove discard",
        run: () => { if (!unresolvedLink()) void runTrashThreads(ids); },
      },
    );
  }

  cmds.push(
    {
      id: "act-search",
      group: "Actions",
      title: "Search",
      keywords: "find query threads artifacts",
      run: () => dispatch({ type: "OPEN_SEARCH", query: "" }),
    },
    {
      id: "act-channels",
      group: "Actions",
      title: "Channels",
      keywords: "chat projects posts",
      run: () => window.location.assign("/channels"),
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
      subtitle: state.theme === t ? "Active" : "",
      keywords: `theme color dark light system ${t}`,
      run: () => chooseMode(t),
    });
  }
  return cmds;
}

const palette = createPaletteController({
  backdropEl: dom.paletteBackdrop,
  inputEl: dom.paletteInput,
  listEl: dom.paletteList,
  closeEl: dom.paletteCloseBtn,
  focusFallback: () => {
    const trigger = dom.headerPaletteBtn.getClientRects().length
      ? dom.headerPaletteBtn
      : dom.mobileTabBar.querySelector('[aria-current="page"]');
    trigger?.focus({ preventScroll: true });
  },
  getContext: () => ({
    commands: buildPaletteCommands(),
    threads: state.threads,
  }),
  onSelectThread: (thread) => {
    dispatch({ type: "OPEN_THREAD", id: thread.id });
  },
  onClose: () => {
    if (state.palette.tag === "Open") {
      dispatch({ type: "PALETTE_CLOSE" });
    }
  },
});


function deliverySigOf(delivery) {
  if (!delivery || typeof delivery !== "object") return "";
  return `${delivery.stage || ""}:${delivery.delivered_to_handle || ""}:${delivery.picked_up_by_handle || ""}:${delivery.handle || ""}`;
}

function artifactMetaSigOf(artifact) {
  if (!artifact || typeof artifact !== "object") return "";
  return `${artifact.id || ""}:${artifact.kind || ""}:${artifact.server_rev ?? ""}:${artifact.artifact_rev ?? ""}:${Boolean(artifact.editing)}:${Boolean(artifact.conflict)}:${Boolean(artifact.submitFailed)}:${Boolean(artifact.reloaded)}:${artifact.submittedAt ?? ""}`;
}

function receiptAction(threadId) {
  const next = nextRequest(state, threadId);
  if (!next) return { label: "Back to inbox", run: () => dispatch({ type: "NAVIGATE_MAIL", filter: "inbox" }) };
  return {
    label: "Next request",
    run: () => {
      if (activeThreadOf(state)?.id !== threadId) return;
      const current = nextRequest(state, threadId);
      if (current) dispatch({ type: isWideViewport() ? "SELECT_THREAD" : "OPEN_THREAD", id: current.id });
      else dispatch({ type: "NAVIGATE_MAIL", filter: "inbox" });
    },
  };
}

function syncThreadDeliveryDom(thread) {
  const receipt = dom.mainContent.querySelector(".answer-receipt");
  if (!receipt) return;
  const next = receipt.querySelector(".form-next");
  if (next) {
    const action = receiptAction(thread.id);
    setText(next, action.label);
  }
  const work = receipt.querySelector(".receipt-work");
  const status = workStatus(thread);
  work.hidden = !status;
  setText(work, status);
  const info = formatDeliveryStatus(deliveryFor(thread));
  let pill = receipt.querySelector(".delivery-pill");
  if (!info || info.stage === "waiting_human") {
    if (pill) pill.hidden = true;
    return;
  }
  if (!pill) {
    pill = el("span");
    work.before(pill);
  }
  pill.hidden = false;
  pill.className = "delivery-pill delivery-pill-" + info.tone;
  pill.dataset.deliveryStage = info.stage;
  setText(pill, info.label);
}

function agentsScrollKey(s) {
  const topic = !isWideViewport() && s.agentsMode === "conversations" && s.agentsSelectedConversation;
  return topic ? `agents:topic:${topic}` : `agents:${s.agentsMode}`;
}

// A resize lays the rows out again before the app hears of it, and WebKit then keeps no row in its
// place. So the split list notes where the open row is, and a narrow list can put it back there.
let heldRow = null;
function holdOpenRow() {
  const id = isWideViewport() && !dom.listPane.hidden ? activeThreadOf(state)?.id : null;
  const row = threadRowMap.get(id)?.li;
  heldRow = row ? { id, offset: rowOffset(row), top: dom.listContent.scrollTop } : null;
  rowsMoved = false;
}
let rowsMoved = false; // Rows came, left or got a new size since the last measure.
/** A scroll moves the row by the way of the scroll, so its frames measure no box. */
function scrollHeldRow() {
  if (rowsMoved) return holdOpenRow();
  if (!heldRow) return;
  const top = dom.listContent.scrollTop;
  heldRow = { ...heldRow, offset: heldRow.offset + heldRow.top - top, top };
}
const rowOffset = row => row.getBoundingClientRect().top - dom.listContent.getBoundingClientRect().top;

function saveScrollForState(s, next, resized) {
  if (!s) return;
  if (s.view.tag === "Mail") {
    if (dom.listContent && !dom.listPane.hidden) {
      // The list is hidden on phones, so the browser cannot anchor it during a refresh.
      const top = dom.listContent.scrollTop;
      const row = next.view.tag === "Thread" ? threadRowMap.get(next.view.id)?.li : null;
      const held = resized && heldRow?.id === row?.dataset.threadId ? heldRow : null;
      const offset = held ? held.offset : row ? rowOffset(row) : 0;
      scrollMemory.set(`mail-list:${s.view.filter}`, { top, id: row?.dataset.threadId, offset });
    }
  } else if (s.view.tag === "Agents") {
    if (dom.detailPane && !dom.detailPane.hidden) {
      scrollMemory.set(agentsScrollKey(s), dom.detailPane.scrollTop);
    }
  } else if (["Settings", "Search", "Library"].includes(s.view.tag)) {
    if (dom.detailPane && !dom.detailPane.hidden) {
      scrollMemory.set(s.view.tag.toLowerCase(), dom.detailPane.scrollTop);
    }
  }
}

function failDeepLink(error) {
  pendingDeepLink = null;
  dispatch({ type: 'LINK_FAILED' });
  if (error) {
    linkNotice = error;
    dispatch({ type: 'NOTICE_ERROR', text: error });
  }
}

function startupPending() {
  const phase = document.documentElement.dataset.startup;
  return phase && phase !== 'ready';
}

function revealWorkspace() {
  if (startupPending()) window.dispatchEvent(new Event('postbox-ready'));
}

// A focus that follows a press or a link shows no ring. After a key it does.
let lastInputWasKey = false;
document.addEventListener("keydown", () => { lastInputWasKey = true; }, true);
document.addEventListener("pointerdown", () => { lastInputWasKey = false; }, true);
const quietFocus = () => ({ preventScroll: true, focusVisible: lastInputWasKey });

const LIST_ACTIONS = new Set(['THREADS_LOADED', 'TRASH_LOADED', 'SYNC_AUTH_REQUIRED']);
/** Every other action that changes the topics is newer than the lists that still run. */
function noteTopicChanges(prev, action) {
  if (LIST_ACTIONS.has(action.type)) return;
  if (state.threads !== prev.threads) topicChanges.note(prev.threads, state.threads, listReads.newest());
  if (state.trashedThreads !== prev.trashedThreads && trashReads.discard()) scheduleSseRefresh(false);
}

/** An ended session has its own screen, and an error of an older sign-in has no place on this page. */
function noticeFailure(error, fallback) {
  if (error?.sessionEnded) return;
  dispatch({ type: "NOTICE_ERROR", text: error?.message || fallback });
}

const NOOP_RENDER_ACTIONS = new Set([
  "READER_ACTING", "READER_ACTED", "READER_ADVANCED",
  "VIEWER_LOADED", "PASSWORD_STATUS_UPDATED", "TRASH_LOADED",
]);

/** A key in the search field changes nothing else on the page, as long as no results and no address of a search show. */
const typesInSearch = (prev, next) =>
  prev.view.tag === "Search" && next.view.tag === "Search" && prev.view.phase === "Idle" &&
  postLink.tag === "Idle" && !isSignedOut(next) && searchIsMounted();

function dispatch(action) {
  const prev = state;
  let next = reduce(state, action);

  let leftPost = false;
  if (postLink.tag !== 'Idle') {
    if (action.type === 'SYNC_AUTH_REQUIRED') {
      postLink = nextPostLink(postLink, { type: 'AUTH' });
      // The renewed visit is newer than every command that started before it.
      routeSeq++;
    } else if (next !== prev && leavesPost(postLink, action, next.view !== prev.view)) {
      if (postLink.tag === 'Missing' && next.notice.text === POST_UNAVAILABLE) next = reduce(next, { type: 'NOTICE_CLEAR' });
      leavePost(false, ['THREAD_TRASHED', 'THREAD_PURGED', 'THREAD_PHASE_CHANGED'].includes(action.type));
      leftPost = true;
    }
  }

  // Live events advance the cursor even when nothing on screen changed.
  if (action.type === "SYNC_LIVE" && prev.sync.tag === "Live") {
    state = next;
    return;
  }

  // Only the Agents view reads stale timelines, shows agent highlights, or renders the activity feed.
  if (["TIMELINES_CHANGED", "HIGHLIGHT_AGENT", "ACTIVITY_LOADED"].includes(action.type) && next.view.tag !== "Agents") {
    state = next;
    return;
  }

  // A step or refresh that changes nothing in state needs no new render.
  if (next === prev && !leftPost && NOOP_RENDER_ACTIONS.has(action.type)) return;

  if (action.type === "SEARCH_QUERY_CHANGED" && typesInSearch(prev, next)) {
    state = next;
    patchSearchView(next.view);
    return;
  }

  const viewChanged =
    prev.view.tag !== next.view.tag ||
    (prev.view.tag === "Mail" && next.view.tag === "Mail" && prev.view.filter !== next.view.filter) ||
    (prev.view.tag === "Agents" && next.view.tag === "Agents" && agentsScrollKey(prev) !== agentsScrollKey(next));

  if (viewChanged) {
    saveScrollForState(prev, next, action.type === "VIEWPORT_CHANGED");
    if (prev.view.tag === "Search" && action.type === "OPEN_THREAD") {
      // Reveal the hit in split Mail now, or when Back restores the list on smaller screens.
      scrollMemory.set(`mail-list:${activeMailFilter(next)}`, { top: 0, id: action.id, offset: 0 });
    }
    if (next.view.tag === "Mail") {
      pendingScrollRestore = { target: "list", key: `mail-list:${next.view.filter}` };
    } else if (next.view.tag === "Agents") {
      pendingScrollRestore = { target: "detail", key: agentsScrollKey(next) };
    } else if (["Settings", "Search", "Library"].includes(next.view.tag)) {
      pendingScrollRestore = { target: "detail", key: next.view.tag.toLowerCase() };
    } else {
      pendingScrollRestore = null;
    }
  }

  if (action.type === "SYNC_AUTH_REQUIRED") {
    readingRest.stop();
    scrolledStream = null;
  } else if (viewChanged || (mountedDetail && activeThreadOf(next)?.id !== mountedDetail.threadId)) {
    readingRest.flush();
    scrolledStream = null;
  }

  // Keep the address of an opened link for Back and Forward. Only accepted
  // navigation away from the link may retire its request and replace its URL.
  const backToList = action.type === 'CLOSE_OR_BACK' && next.view !== prev.view;
  const moved = next !== prev && !action.linkVisit && !action.postVisit && (backToList || USER_NAV_ACTIONS.has(action.type));
  if (moved) pendingDeepLink = null;

  state = next;
  if (next.notice !== prev.notice) commandHold.noticeShown(resultOf(next.notice));
  noteTopicChanges(prev, action);
  if (readLimit && (activeThreadOf(state)?.id !== readLimit || action.type === 'READER_CHOSE' ||
      (['OPEN_THREAD', 'SELECT_THREAD'].includes(action.type) && !action.linkVisit && !action.postVisit))) readLimit = null;
  if (prev.linkHold.tag !== next.linkHold.tag) saveNavigationState();

  if (action.type === "SYNC_AUTH_REQUIRED" && prev.view.tag === "Artifact" && !pendingDeepLink && postLink.tag === 'Idle') {
    pendingDeepLink = { kind: "artifact", id: prev.view.id };
  }

  if (prev.view.tag === 'Settings' && state.view.tag !== 'Settings') profilePhotos?.leaveSettings();
  if (action.type === 'SYNC_AUTH_REQUIRED') {
    // A list or event from the previous sign-in must not reopen a view or consume its URL.
    stopEvents();
    closeOverlay();
    closeActiveReactionPicker();
    mintedSecret = null;
    adminState = NO_ADMIN_DATA;
    adminCommands = new Set();
    adminReadSequence++;
    clearThreadRows();
    threadsLoadedOnce = false;
    formSubmitsInFlight = new Set();
    standaloneFormSubmitsInFlight = new Set();
    commandsRunning = new Set();
    topicChanges.clear();
    for (const reads of [listReads, trashReads, viewerReads, passwordReads]) reads.discard();
    if (pendingDeepLink) pendingDeepLink = {...pendingDeepLink};
    if (pendingDeepLink || postLink.tag === 'Waiting') state = reduce(state, { type: 'LINK_STARTED' });
  }
  if (action.type === 'SYNC_AUTH_REQUIRED' || (prev.viewer && viewerChanged(prev.viewer, state.viewer))) {
    activityList = transitionLibrary(activityList, { type: 'CLOSED' });
    activityPage = null;
    library?.destroy();
    library = null;
    profilePhotos?.clear();
    if (action.type === 'SYNC_AUTH_REQUIRED' && !action.signedOut) holdDrafts(prev.viewer, forumDelivery?.recipient);
    else {
      dropDrafts();
      if (action.type === 'SYNC_AUTH_REQUIRED') inTab(forgetStash);
    }
    forumDelivery?.clear();
    forumReceipts?.clear();
    peerReads.discard();
    readMarkedFor = new Set();
    resetThreadLoads();
    clearEditors();
  }
  if (action.type === 'VIEWER_LOADED') takeDrafts();
  if (state.threads !== prev.threads || state.viewer !== prev.viewer) settleReplies(state.threads, state.viewer?.handle, forumDelivery?.came);

  if (state.theme !== prev.theme) {
    writeStoredTheme(state.theme);
  }
  if (state.themePreset !== prev.themePreset) {
    writeStoredThemePreset(state.themePreset);
  }
  if (state.customTheme !== prev.customTheme) {
    saveCustomTheme(state.customTheme);
  }
  if (
    state.theme !== prev.theme ||
    state.themePreset !== prev.themePreset ||
    state.customTheme !== prev.customTheme
  ) {
    applyThemeAttribute();
  }
  if (state.listWidth !== prev.listWidth) {
    writeStoredListWidth(state.listWidth);
    applyListWidthStyle();
  }
  if (prev.view.tag !== state.view.tag || prev.lastMailFilter !== state.lastMailFilter || action.type === 'LINK_STARTED') {
    pendingPurgeId = null;
    closeActiveReactionPicker();
    profilePopover.close();
    closeOverlay();
    closeLightbox();
  } else if (state.sync.tag === 'AuthRequired' || prev.viewer?.handle !== state.viewer?.handle) {
    profilePopover.close();
  }

  // A link that waits or failed keeps its address until the reader goes somewhere else.
  const searches = SAME_ENTRY_ACTIONS.has(action.type) && !linkIsOnItsWay();
  if (next !== prev && (moved || leftPost || searches || linkIsGone())) syncAddress(action, moved);

  if (state.palette.tag === "Open") {
    if (!palette.isOpen()) {
      palette.open();
    } else if (
      prev.threads !== state.threads || prev.trashedThreads !== state.trashedThreads ||
      prev.activeThreadId !== state.activeThreadId || prev.theme !== state.theme ||
      prev.bulkMode !== state.bulkMode || prev.selectedIds !== state.selectedIds
    ) {
      palette.refresh();
    }
  } else if (palette.isOpen()) {
    palette.close();
  }

  const focused = document.activeElement;
  const reading = viewChanged ? null : captureReading(dom.detailPane, postLink.tag === 'Linked');
  render();
  // Authentication and newer list responses can finish before the first request.
  if (action.type === 'THREADS_LOADED' || state.sync.tag === 'AuthRequired' || state.view.tag === 'Artifact') {
    revealWorkspace();
  }
  finishReading(dom.detailPane, reading, followLatest);
  attention.rename(titleOfView());
  if (prev.drawerOpen !== state.drawerOpen || prev.viewport !== state.viewport) {
    syncNavigationFocus(prev, focused);
  }
  syncCalm();
  if (action.type === "THREADS_LOADED") {
    threadsLoadedOnce = true;
    for (const done of listWaiters.splice(0)) done();
  }
  syncAttention(action.type === 'THREADS_LOADED' || action.type === 'SYNC_AUTH_REQUIRED');
  if (viewChanged) moveScreen(prev, action);

  if (pendingScrollRestore) {
    const restore = pendingScrollRestore;
    pendingScrollRestore = null;
    const saved = scrollMemory.get(restore.key);
    if (restore.target === "list" && dom.listContent && !dom.listPane.hidden) {
      const row = threadRowMap.get(saved?.id)?.li;
      if (row) {
        dom.listContent.scrollTop += rowOffset(row) - saved.offset;
      } else {
        dom.listContent.scrollTop = saved?.top ?? 0;
      }
    } else if (restore.target === "detail" && dom.detailPane && !dom.detailPane.hidden) {
      dom.detailPane.scrollTop = typeof saved === "number" ? saved : 0;
    }
  }


  restoreScroll();
  if (action.type === 'OPEN_SEARCH' && !action.fromHistory && state.view.tag === 'Search' && mountedSearch) {
    dom.detailPane.scrollTop = 0;
    mountedSearch.input.focus({ preventScroll: true });
  }
  if (
    state.view.tag === "Artifact" &&
    (prev.view.tag !== "Artifact" || prev.view.id !== state.view.id) &&
    dom.detailPane
  ) {
    dom.detailPane.scrollTop = 0;
  }
  if (action.type === 'OPEN_THREAD' && state.view.tag === 'Thread') dom.mobileBackBtn.focus(quietFocus());
  if ((action.type === 'MOVE_SELECTION' || action.type === 'OPEN_THREAD') && state.view.tag === 'Mail') {
    const item = threadRowMap.get(state.activeThreadId)?.mainBtn;
    item?.focus(quietFocus());
    item?.scrollIntoView({block:'nearest'});
  }
  if (state.view.tag === "Settings" && prev.view.tag !== "Settings") {
    void loadAdminConsoleData();
    void refreshPasswordStatus();
  }
  if (state.view.tag === "Agents" && prev.view.tag !== "Agents") {
    void refreshActivity();
    void refreshPeers();
  }

  if (state.view.tag === 'Agents') markSelectedConversationRead();
  void markOpenedReportRead();
  const active = activeThreadOf(state);
  if (heldRow?.id !== active?.id) holdOpenRow();
  if (active && (state.view.tag === "Thread" || (state.view.tag === "Mail" && isWideViewport()))) {
    if (state.sync.tag === 'AuthRequired') return;
    syncLinkedPost(active, action.type === 'VIEWPORT_CHANGED');
    void ensureThreadArtifact(active.id);
    if (!readingHistory(mountedDetail?.stream)) void markActiveThreadRead(active);
  }
}

function syncCalm() {
  const counts = mailFilterCounts(listedThreads(state), state.trashedThreads);
  const filter = activeMailFilter(state);
  const hasHeldThread = hasPinnedThread(state);
  const shouldShow =
    state.view.tag === "Mail" &&
    filter === "inbox" &&
    counts.inbox === 0 &&
    !hasHeldThread &&
    !isSignedOut(state);
  calm.sync(shouldShow, state.calm.tag);
}

// The list names the kind of an attachment, so its parts load with it and not after it.
function startArtifactParts(id, kind) {
  if (demoMode || !["form", "markdown"].includes(kind)) return {};
  const parts = kind === "form"
    ? { answers: api.getArtifactAnswers(id) }
    : { comments: api.getArtifactComments(id), revisions: api.getArtifactRevisions(id) };
  // hydrateNormalizedArtifact reads the errors. The artifact can fail first, and then nothing reads them.
  void Promise.allSettled(Object.values(parts));
  return parts;
}

// An answer can land between the two requests, and the early one can fail. Then the answers load after the form.
async function answersOf(raw, early) {
  const [{ value: envelope }] = await Promise.allSettled([early]);
  const current = envelope && envelope.server_rev === (raw.artifact?.server_rev ?? raw.server_rev);
  return current ? envelope : api.getArtifactAnswers(raw.artifact?.id ?? raw.id);
}

async function hydrateNormalizedArtifact(raw, parts = {}) {
  if (!raw) return null;
  const artifactId = raw.artifact?.id ?? raw.id;
  const kind = raw.revision?.kind ?? raw.artifact?.kind ?? raw.kind;
  let comments = null;
  let answersEnvelope = null;
  let revisions = Array.isArray(raw.revisions) ? raw.revisions : null;

  // The stage loads an older revision only when the reader picks one, so the list of revisions
  // is not needed here.
  if (!demoMode && artifactId && kind !== 'html' && kind !== 'files') {
    const loadOptional = (promise, label) =>
      promise.catch((err) => {
        console.warn(`Could not load ${label}:`, err?.status || err?.name || err);
        return null;
      });
    const revPromise =
      kind === "markdown" || kind === "diff" || (raw.artifact?.current_rev || 1) > 1
        ? loadOptional(parts.revisions ?? api.getArtifactRevisions(artifactId), "artifact revisions")
        : Promise.resolve(null);

    if (kind === "markdown") {
      const [cRes, rRes] = await Promise.all([
        loadOptional(parts.comments ?? api.getArtifactComments(artifactId), "artifact comments"),
        revPromise,
      ]);
      comments = Array.isArray(cRes?.comments) ? cRes.comments : [];
      if (Array.isArray(rRes?.revisions) && rRes.revisions.length > 0) revisions = rRes.revisions;
    } else if (kind === "form") {
      const [aRes, rRes] = await Promise.all([answersOf(raw, parts.answers), revPromise]);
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

async function loadNormalizedArtifact(artifactId, rev, kind) {
  if (!artifactId) return null;
  const parts = startArtifactParts(artifactId, kind);
  const raw = await api.getArtifact(artifactId, rev);
  return hydrateNormalizedArtifact(raw, parts);
}

function markSelectedConversationRead() {
  // A default desktop preview is not a deliberate visit.
  if (postLink.tag !== 'Idle' || !state.agentsSelectedConversation || state.agentsMode !== 'conversations') return;
  const stream = dom.mainContent.querySelector('.agent-forum-stream');
  const id = stream?.dataset.threadId;
  if (!mayActOn(state, id)) return;
  if (!id || state.agentsSelectedConversation !== 'thread:' + id || readingHistory(stream)) return;
  const thread = state.threads.find(t => t.id === id);
  if (thread?.unread_for_human) void markActiveThreadRead(thread, stream);
}

async function saveReportRead(id, rev, viewer) {
  if (!validLinkId(id) || !Number.isSafeInteger(rev) || rev < 1) throw new Error('Invalid report revision');
  const receipt = await api.markArtifactRead(id, rev);
  if (receipt?.via !== 'human' || receipt.principal_id !== viewer.principal_id ||
      receipt.artifact_id !== id || receipt.artifact_rev !== rev) {
    throw new Error('Invalid report read receipt');
  }
}

async function markOpenedReportRead() {
  if (!isHumanViewer(state.viewer) || startupPending() || unresolvedLink() || document.hidden || dom.detailPane.hidden) return;
  const view = state.view;
  const standalone = view.tag === 'Artifact' && view.phase === 'Ready';
  const thread = standalone ? null : activeThreadOf(state);
  // A standalone report keeps its own rule (opened by its link); a thread report
  // needs the reader's choice of its thread.
  if (!standalone && !mayActOn(state, thread?.id)) return;
  const report = standalone ? view.artifact : thread?.artifact;
  if (!report || report.kind === 'form') return;
  const { id, artifact_rev: rev } = report;
  if (standalone) {
    if (!report.artifact_unread || view.id !== id) return;
  } else if (!view.openedReport || view.openedReport.id !== id || view.openedReport.rev !== rev ||
      !thread.artifact_unread || thread.artifact_id !== id || thread.artifact_rev !== rev ||
      thread.trashed_at != null || mountedDetail?.threadId !== thread.id || mountedDetail.artifactSlot.hidden ||
      pendingArtifactRead(thread, state.artifactReads)) return;

  const seen = readMarkedFor;
  const key = `report/${id}/${rev}`;
  if (seen.has(key)) return;
  seen.add(key);
  try {
    await saveReportRead(id, rev, state.viewer);
    if (seen !== readMarkedFor || standalone) return;
    const latest = state.threads.find(t => t.id === thread.id);
    if (latest?.artifact_id === id && latest.artifact_rev === rev && latest.artifact_unread) {
      dispatch({ type: 'THREAD_UPSERT', thread: { ...latest, artifact_unread: false } });
    }
  } catch (error) {
    if (seen !== readMarkedFor) return;
    seen.delete(key);
    console.warn('Could not mark the report as read.', error?.status);
  }
}

async function savePostRead(id, lastId, viewer) {
  const result = await api.markThreadRead(id, lastId);
  if (result?.thread_id !== id || !Array.isArray(result.reads) ||
      !result.reads.some(r => r?.via === 'human' && r.principal_id === viewer.principal_id &&
        r.last_read_message_id === lastId)) {
    throw new Error('Invalid post read receipt');
  }
  return result.reads;
}

async function markActiveThreadRead(thread, conversation = null) {
  if (!isHumanViewer(state.viewer) || startupPending() || unresolvedLink() || !mayActOn(state, thread?.id) || !thread ||
      thread.trashed_at != null || pendingArtifactRead(thread, state.artifactReads)) return;
  const msgs = Array.isArray(thread.messages) ? thread.messages : [];
  if (msgs.length < (thread.message_count || 0)) return;
  const lastId = msgs.at(-1)?.id;
  if (!lastId || document.hidden || (!conversation && mountedDetail?.threadId !== thread.id)) return;
  const stream = conversation ?? mountedDetail.stream;
  const post = conversation ? [...stream.querySelectorAll('[data-message-id]')].at(-1)
    : stream.querySelector('.forum-post:last-of-type');
  if (!permitsRead(postLink, thread.id, lastId) || (postLink.tag === 'Idle' && readLimit === thread.id) ||
      state.sync.tag === 'AuthRequired' || dom.detailPane.hidden) return;
  if (!post || post.dataset.messageId !== lastId) return;
  const frame = dom.detailPane.getBoundingClientRect();
  const body = post.querySelector('.forum-post-body, .agent-forum-post-body').getBoundingClientRect();
  const history = stream.getBoundingClientRect();
  if (body.bottom <= Math.max(history.top, frame.top) || body.top >= Math.min(history.bottom, frame.bottom)) return;
  const key = thread.id + ':' + lastId;
  const seen = readMarkedFor;
  if (seen.has(key)) return;
  seen.add(key);
  try {
    const reads = await savePostRead(thread.id, lastId, state.viewer);
    if (seen !== readMarkedFor) return;
    const latest = state.threads.find((t) => t.id === thread.id);
    if (!latest || latest.messages?.at(-1)?.id !== lastId || latest.message_count > msgs.length) return;
    dispatch({ type: 'THREAD_UPSERT', thread: { ...latest, unread_for_human: false, reads } });
  } catch (err) {
    if (seen !== readMarkedFor) return;
    seen.delete(key);
    console.warn('Could not mark the visible post as read.', err?.status);
  }
}

const ARTIFACT_READ_ERROR = 'Could not mark all artifacts as read.';

async function markAllArtifactsRead() {
  if (!isHumanViewer(state.viewer) || startupPending() || unresolvedLink() || state.artifactReads.tag !== 'Idle') return;
  if (state.notice.text === ARTIFACT_READ_ERROR) dispatch({ type: 'NOTICE_CLEAR' });
  dispatch({ type: 'ARTIFACTS_READ_START' });
  const batch = state.artifactReads;
  if (batch.tag !== 'Saving') return;
  const queue = batch.targets.values();
  const saved = new Set();
  let failed = false;
  const stillPending = id => {
    const latest = state.threads.find(t => t.id === id);
    return state.artifactReads === batch && hasUnreadMail(latest) && pendingArtifactRead(latest, batch);
  };
  async function worker() {
    for (const thread of queue) {
      const { id } = thread;
      if (!stillPending(id)) continue;
      try {
        if (thread.artifact_unread) {
          await saveReportRead(thread.artifact_id, thread.artifact_rev, state.viewer);
          if (!stillPending(id)) continue;
        }
        if (thread.unread_for_human) {
          // An empty POST reads through the server's latest post, which may have
          // arrived after the tap. Bind each write to the original post count.
          const count = thread.message_count ?? thread.messages?.length;
          if (!validLinkId(id) || !Number.isSafeInteger(count) || count < 1) throw new Error('Invalid read target');
          const messages = thread.messages?.length === count ? thread.messages : await api.listMessages(id);
          if (!stillPending(id)) continue;
          const last = messages[count - 1];
          if (!validLinkId(last?.id) || (last.thread_id != null && last.thread_id !== id)) throw new Error('Invalid post');
          await savePostRead(id, last.id, state.viewer);
          if (state.artifactReads !== batch) return;
          readMarkedFor.add(`${id}:${last.id}`);
        }
        saved.add(id);
      } catch {
        if (state.artifactReads !== batch) return;
        failed = true;
      }
    }
  }
  await Promise.all(Array.from({ length: Math.min(4, batch.targets.size) }, worker));
  if (state.artifactReads !== batch) return;
  dispatch({ type: 'ARTIFACTS_READ_DONE', batch, saved });
  if (failed) dispatch({ type: 'NOTICE_ERROR', text: ARTIFACT_READ_ERROR });
}

async function ensureThreadArtifact(threadId) {
  if (demoMode || !threadId || artifactLoadsInFlight.has(threadId)) return;
  const current =
    state.threads.find((t) => t.id === threadId) ||
    state.trashedThreads.find((t) => t.id === threadId);
  if (!current) return;
  const needsArtifact = !current.artifact && Boolean(current.artifact_id);
  const needsMessages = !messagesLoadedFor.has(threadId);
  if (!needsArtifact && !needsMessages) return;

  const load = artifactLoadsInFlight.begin(threadId);
  if (!load) return;
  if (needsMessages) staleTimelines.delete(threadId);
  let retryCurrent = false;
  // A failure belongs to the visit that started this request, not to a newer one.
  const visitAtStart = postLink.target;
  try {
    const timelinePromise = needsMessages ? api.getThreadTimeline(threadId).catch(error => {
      if (error?.sessionEnded || !load.isCurrent()) return null;
      messagesFailedFor.add(threadId);
      noticeFailure(error, 'Could not refresh the discussion.');
      return null;
    }) : Promise.resolve(null);

    const artifactId = current.artifact_id;
    // The posts still show when the artifact does not load.
    let loaded = needsArtifact ? await loadNormalizedArtifact(artifactId, undefined, current.artifact_kind).catch(error => {
      if (error?.sessionEnded || !load.isCurrent()) return null;
      noticeFailure(error, "Failed to load thread details.");
      return null;
    }) : current.artifact;

    const response = await timelinePromise;
    if (!load.isCurrent() || state.sync.tag === "AuthRequired") return;
    const latest =
      state.threads.find((t) => t.id === threadId) ||
      state.trashedThreads.find((t) => t.id === threadId) ||
      current;
    if (latest === current && !state.threads.includes(latest) && !state.trashedThreads.includes(latest)) return;
    const stillNeeded = () =>
      activeThreadOf(state)?.id === threadId || (postLink.tag === 'Opening' && postLink.target.threadId === threadId);
    if (supersededLoad(current, latest)) {
      messagesLoadedFor.delete(threadId);
      retryCurrent = stillNeeded();
      return;
    }
    if (latest.artifact_id && latest.artifact_id !== artifactId) return;
    if (!needsArtifact || (latest.artifact && latest.artifact !== current.artifact)) loaded = latest.artifact;
    const timeline = (response?.thread_id == null || response.thread_id === threadId) &&
      acceptsTimeline(current, latest, response?.messages) ? response : null;
    if (timeline) {
      // An event that arrived during this fetch marked the timeline stale: retry once the lock clears.
      if (!staleTimelines.has(threadId)) messagesLoadedFor.add(threadId);
      else retryCurrent = stillNeeded();
      messagesFailedFor.delete(threadId);
    }
    else if (response && current !== latest) retryCurrent = stillNeeded();
    const hydratedMessages = timeline?.messages ?? null;
    const hydratedEvents = Array.isArray(timeline?.events) ? timeline.events : null;
    const hydratedReads = Array.isArray(timeline?.reads) ? timeline.reads : null;
    const hydratedParticipants = Array.isArray(timeline?.participants) ? timeline.participants : null;
    const prevMsgs = Array.isArray(latest.messages) ? latest.messages : [];
    const messagesChanged =
      Array.isArray(hydratedMessages) &&
      (hydratedMessages.length !== prevMsgs.length ||
        JSON.stringify(hydratedMessages) !== JSON.stringify(prevMsgs));
    const eventsChanged =
      Array.isArray(hydratedEvents) &&
      JSON.stringify(hydratedEvents) !== JSON.stringify(latest.events || []);
    const artifactChanged = Boolean(needsArtifact && loaded && loaded !== latest.artifact);
    if (!artifactChanged && !messagesChanged && !eventsChanged) return;

    dispatch({
      type: "THREAD_UPSERT",
      thread: {
        ...latest,
        artifact_id: artifactId ?? latest.artifact_id,
        artifact_kind: latest.artifact_kind ?? loaded?.kind,
        artifact: loaded ?? latest.artifact,
        messages: hydratedMessages ?? latest.messages,
        events: hydratedEvents ?? latest.events,
        reads: hydratedReads ?? latest.reads,
        participants: hydratedParticipants ?? latest.participants,
      },
    });
  } catch (err) {
    if (load.isCurrent()) noticeFailure(err, "Failed to load thread details.");
  } finally {
    load.finish();
    if (!load.isCurrent()) return;
    if (retryCurrent) void ensureThreadArtifact(threadId);
    else if (postLink.tag === 'Opening' && postLink.target.threadId === threadId) {
      // A cached timeline can be identical, so no THREAD_UPSERT was necessary.
      if (messagesLoadedFor.has(threadId)) syncLinkedPost(activeThreadOf(state));
      else if (postLink.target !== visitAtStart) void ensureThreadArtifact(threadId);
      else missingPost(postLink.target);
    }
  }
}

// A bound link stays bound while a command runs; only a command that the hub
// accepts releases it (READER_ACTED ok), so a rejected command cannot open a fallback.
// The visit token ties a result to the link visit that started the command.
// Each command keeps the post visit it started from and its effect ('trash',
// 'snooze' or null). While the command is pending, or after the hub accepted it, a
// live refresh that shows that effect ends that visit quietly instead of failing the
// link or reopening it. A newer visit to the same thread is a different target.
const pendingPostEffects = new Map(); // target -> list of effects in flight
const acceptedPostEffects = new WeakMap(); // target -> set of accepted effects
// target -> { effect, serial }: what a refresh showed while only a pending command
// explained it, and the choice serial at that time.
const deferredPostEffects = new Map();
function pendingExplains(target, effect) {
  return Boolean(target) && (pendingPostEffects.get(target)?.includes(effect) ?? false);
}
function acceptedExplains(target, effect) {
  return Boolean(target) && (acceptedPostEffects.get(target)?.has(effect) ?? false);
}
function ownCommandExplains(target, effect) {
  return pendingExplains(target, effect) || acceptedExplains(target, effect);
}
// When the last pending command that could explain a deferred change finishes: an
// accepted one ends the visit quietly; otherwise a lost post fails the link and a
// snoozed thread keeps the visit in view.
function settleDeferredPost(id, post) {
  const deferred = deferredPostEffects.get(post);
  if (!deferred || pendingExplains(post, deferred.effect)) return;
  deferredPostEffects.delete(post);
  const accepted = acceptedExplains(post, deferred.effect);
  // The reader left the visit first: readerActed decides about the choice.
  if (postLink.target !== post || postLink.tag === 'Idle' || postLink.tag === 'Missing') return;
  if (accepted) leavePost(true, true);
  else if (deferred.effect === 'trash') missingPost(post);
  else keepNewerPostVisit(id);
}
function readerActing(id, effect = null) {
  const post = postLink.tag !== 'Idle' && postLink.target?.threadId === id ? postLink.target : null;
  if (post) pendingPostEffects.set(post, [...(pendingPostEffects.get(post) ?? []), effect]);
  const serial = state.chosenSerial ?? 0;
  dispatch({ type: 'READER_ACTING', id });
  return { visit: state.linkHold.visit, post, effect, serial };
}
// A post visit that the reader opened after the command started keeps its thread
// in view when the command result moves the selection (as the live refresh does).
function keepNewerPostVisit(id) {
  const target = postLink.target;
  if (!target || target.threadId !== id || !['Opening', 'Linked'].includes(postLink.tag)) return;
  // On screen: the Thread view of it, or a row of the Mail list. A bound thread that
  // left the list filter is active but has no detail pane until it opens again.
  const onScreen = activeThreadOf(state)?.id === id &&
    (state.view.tag === 'Thread' || visibleThreads(state).some(t => t.id === id));
  if (ownCommandExplains(target, 'snooze') || onScreen) return;
  postLink = nextPostLink(postLink, { type: 'REOPEN', target });
  dispatch({ type: 'OPEN_THREAD', id, postVisit: true });
}
function readerActed(id, ok, command) {
  const { visit, post, effect, serial } = command;
  if (post) {
    const rest = [...(pendingPostEffects.get(post) ?? [])];
    rest.splice(rest.indexOf(effect), 1);
    if (rest.length) pendingPostEffects.set(post, rest);
    else pendingPostEffects.delete(post);
    if (ok) acceptedPostEffects.set(post, new Set([...(acceptedPostEffects.get(post) ?? []), effect]));
  }
  dispatch({ type: 'READER_ACTED', id, ok, visit });
  // A rejected Trash of a post visit that the reader already left, while the thread
  // is gone: the link was lost, so the choice that it made ends (unless chosen again).
  const gone = !state.threads.some(t => t.id === id) || state.trashedThreads.some(t => t.id === id);
  if (!ok && post && effect === 'trash' && postLink.target !== post && gone) dispatch({ type: 'CHOICE_LOST', id, serial });
  // After the command's own notices, so "Post unavailable" is the one that stays.
  if (post) queueMicrotask(() => {
    settleDeferredPost(id, post);
    // A rejected command holds a thread that left the list; its post visit opens again.
    if (!ok) keepNewerPostVisit(id);
  });
}
// After the local update of the reader's own accepted command on the chosen thread,
// the row that the command named at its start becomes chosen (state.js advanceToken).
// A newer visit owns the view otherwise.
function readerAdvanced(token, route) {
  if (token && route === routeSeq) dispatch({ type: 'READER_ADVANCED', ...token });
}

const isReader = view => view.tag === 'Thread' || view.tag === 'Artifact';

/** Only a press in the app moves a phone screen. A browser swipe has its own movement. */
function moveScreen(prev, action) {
  if (isWideViewport() || state.viewport !== prev.viewport || isReader(prev.view) === isReader(state.view)) return;
  if (isReader(state.view)) {
    if (action.type === 'OPEN_THREAD' && !action.linkVisit && !action.postVisit) enterScreen(dom.detailPane, 'forward');
  } else if (action.type === 'CLOSE_OR_BACK' || performance.now() < pressedBack) {
    enterScreen(dom.listPane.hidden ? dom.detailPane : dom.listPane, 'back');
  }
}

/**
 * The lists show the result of a command with the press, and the hub answers later. A topic that is open in
 * its own screen closes too. An opened link keeps its topic on the screen until the hub accepts the command.
 */
function sendAway(ids, effect, { endsSelection = false } = {}) {
  const boundId = state.linkHold.tag === 'Bound' ? state.linkHold.threadId : null;
  const linkedId = postLink.tag !== 'Idle' ? postLink.target?.threadId : null;
  const optimistic = ids.filter(id => id !== boundId && id !== linkedId);
  if (optimistic.length === 0) return { stay: () => {} };
  const closes = state.view.tag === 'Thread' && optimistic.includes(state.view.id) &&
    state.linkHold.tag === 'None' && postLink.tag === 'Idle';
  closeRowGap = true;
  dispatch({ type: 'THREADS_LEAVING', ids: optimistic, effect, endsSelection });
  closeRowGap = false;
  const entries = state.leaving;
  if (closes) dispatch({ type: 'CLOSE_OR_BACK' });
  // The hub refused: the topic comes back to its place.
  return { stay: (id) => { if (entries[id]) dispatch({ type: 'THREAD_STAYED', id, entry: entries[id] }); } };
}

let commandsRunning = new Set();

/**
 * A second press while the same command runs on a thread does nothing, unless the reader opened the thread again:
 * a newer visit has its own command. An update of the page waits for the command.
 */
async function runCommand(action, ids, send) {
  const running = commandsRunning;
  const visit = routeSeq;
  const key = id => `${visit}:${action}:${id}`;
  const targets = [...new Set(ids || [])].filter(id => !running.has(key(id)));
  if (targets.length === 0) return;
  for (const id of targets) running.add(key(id));
  try {
    await commandHold.run(() => send(targets));
  } finally {
    for (const id of targets) running.delete(key(id));
  }
}

const runThreadCommand = (id, action) => runCommand(action, [id], () => sendThreadCommand(id, action));
const runBulkCommand = (ids, action) =>
  action === "trash" ? runTrashThreads(ids) : runCommand(action, ids, targets => sendBulkCommand(targets, action));
const runTrashThreads = (ids) => runCommand("trash", ids, trashThreads);
const runRestoreThreads = (ids) => runCommand("restore", ids, restoreThreads);
const runPurgeThread = (id) => runCommand("purge", [id], () => purgeThread(id));

/**
 * The sign-in that a command belongs to. After a sign-out (`left`) its result is not for this page. A new token
 * also stops the rest of the command (`stopped`), but the same reader then sees what changed and what did not.
 */
function commandSession() {
  const signedIn = api.trackSession();
  const running = commandsRunning;
  return {
    left: () => running !== commandsRunning,
    stopped: () => (signedIn() ? null : new Error("The sign-in changed.")),
  };
}

/**
 * A command that shows its answer on the page. An update waits for it and for its error. After a sign-out or a new
 * token the answer is not for this reader, so `show` does not get it. Returns the result of `show`, or false.
 */
const runPageCommand = (send, show, failed) => commandHold.run(async () => {
  const signedIn = api.trackSession();
  const noticeBefore = state.notice;
  // The error of another command that ended first stays.
  const notify = (action) => {
    if (state.notice === noticeBefore || state.notice.tag !== "Error") dispatch(action);
  };
  try {
    const answer = await send();
    return signedIn() ? show(answer, notify) : false;
  } catch (error) {
    noticeFailure(error, failed);
    return false;
  }
});

/** The answer has the reactions of its own moment. Posts that changed after the press can be newer, so read them again. */
function toggleReaction(threadId, msgId, emoji) {
  const find = () => state.threads.find((t) => t.id === threadId);
  const before = find()?.messages;
  return runPageCommand(() => api.toggleReaction(threadId, msgId, emoji), (answer) => {
    const latest = find();
    if (!latest) return;
    if (latest.messages !== before) {
      dispatch({ type: "TIMELINES_CHANGED", threadId });
      scheduleSseRefresh(false);
      return;
    }
    const messages = (latest.messages || []).map((m) => m.id === msgId ? { ...m, reactions: answer.reactions || [] } : m);
    dispatch({ type: "THREAD_UPSERT", thread: { ...latest, messages } });
  }, "Reaction failed.");
}

async function sendThreadCommand(threadId, action) {
  // The prediction includes the return to the list after a snooze in the open thread.
  const closes = state.view.tag === 'Thread' && state.view.id === threadId;
  const token = action === 'snooze'
    ? advanceToken(state, threadId, [{ type: 'THREAD_PHASE_CHANGED', id: threadId, state: { phase: 'snoozed' } },
      ...(closes ? [{ type: 'CLOSE_OR_BACK' }] : [])]) : null;
  const visit = readerActing(threadId, action === 'snooze' ? 'snooze' : null);
  const route = routeSeq;
  const session = commandSession();
  const away = action === 'snooze' ? sendAway([threadId], 'snooze') : null;
  try {
    let res;
    try {
      res = await api.sendCommand(threadId, action);
    } catch (err) {
      away?.stay(threadId);
      readerActed(threadId, false, visit);
      throw err;
    }
    readerActed(threadId, true, visit);
    if (session.left()) return;
    const nextState =
      res?.next?.state || { phase: action === "snooze" ? "snoozed" : "working" };
    dispatch({
      type: "THREAD_PHASE_CHANGED",
      id: threadId,
      state: nextState,
      approval: res?.next?.approval,
      // A newer visit (Back, Forward, a link) owns the view now; do not leave it.
      keepVisit: route !== routeSeq,
    });
    keepNewerPostVisit(threadId);
    if (route === routeSeq && state.view.tag === "Thread" && state.view.id === threadId && action === "snooze") {
      dispatch({ type: "CLOSE_OR_BACK" });
    }
    readerAdvanced(token, route);
    const counts = mailFilterCounts(listedThreads(state), state.trashedThreads);
    if (state.view.tag === "Mail" && state.view.filter === "inbox" && counts.inbox === 0) {
      dispatch({ type: "NOTICE_CLEAR" });
    } else {
      dispatch({ type: "NOTICE_INFO", text: COMMAND_NOTICE_LABELS[action] || "Updated thread." });
    }
  } catch (err) {
    if (state.notice.text !== POST_UNAVAILABLE) noticeFailure(err, "Command failed.");
  }
}

async function sendBulkCommand(targets, action) {
  const route = routeSeq;
  const session = commandSession();
  let okCount = 0;
  let lastError = null;
  const tokens = new Map(action === 'snooze' ? targets.map(id =>
    [id, advanceToken(state, id, { type: 'THREAD_PHASE_CHANGED', id, state: { phase: 'snoozed' } })]) : []);
  const visits = new Map(targets.map(id => [id, readerActing(id, action === 'snooze' ? 'snooze' : null)]));
  const away = action === 'snooze' ? sendAway(targets, 'snooze', { endsSelection: true }) : null;
  for (const id of targets) {
    // The rest must not run for the next person who signs in.
    const stopped = session.stopped();
    if (stopped) {
      away?.stay(id);
      readerActed(id, false, visits.get(id));
      lastError ??= stopped;
      continue;
    }
    try {
      const res = await api.sendCommand(id, action);
      readerActed(id, true, visits.get(id));
      if (session.left()) continue;
      const nextState =
        res?.next?.state || { phase: action === "snooze" ? "snoozed" : "working" };
      dispatch({
        type: "THREAD_PHASE_CHANGED",
        id,
        state: nextState,
        approval: res?.next?.approval,
        keepVisit: route !== routeSeq,
      });
      keepNewerPostVisit(id);
      readerAdvanced(tokens.get(id), route);
      okCount += 1;
    } catch (err) {
      away?.stay(id);
      readerActed(id, false, visits.get(id));
      lastError = err;
    }
  }
  if (session.left()) return;
  // The reader can already choose other topics while a Snooze runs.
  if (!away) dispatch({ type: "BULK_CLEAR" });
  if (lastError && okCount === 0) {
    dispatch({ type: "NOTICE_ERROR", text: lastError?.message || "Bulk action failed." });
  } else if (okCount > 0) {
    const verb = action === "snooze" ? "Snoozed" : "Updated";
    dispatch({ type: lastError ? "NOTICE_ERROR" : "NOTICE_INFO", text: `${verb} ${okCount} ${okCount === 1 ? "thread" : "threads"}.${unchangedNote(targets.length - okCount, lastError)}` });
  }
}

function unchangedNote(count, error) {
  return count ? ` ${count} did not change: ${error?.message || "The hub refused the command."}` : "";
}

async function trashThreads(targets) {
  const tokens = new Map(targets.map(id => [id, advanceToken(state, id, { type: 'THREAD_TRASHED', id })]));
  const visits = new Map(targets.map(id => [id, readerActing(id, 'trash')]));
  const route = routeSeq;
  const session = commandSession();
  const trashedIds = [];
  let lastError = null;
  const away = sendAway(targets, 'trash', { endsSelection: true });

  for (const id of targets) {
    const stopped = session.stopped();
    if (stopped) {
      away.stay(id);
      readerActed(id, false, visits.get(id));
      lastError ??= stopped;
      continue;
    }
    try {
      let res;
      try {
        res = await api.trashThread(id);
      } catch (err) {
        away.stay(id);
        readerActed(id, false, visits.get(id));
        throw err;
      }
      readerActed(id, true, visits.get(id));
      if (session.left()) continue;
      dispatch({
        type: "THREAD_TRASHED",
        id,
        trashed_at: res?.trashed_at,
        purge_at: res?.purge_at,
        // A newer visit (Back to a post, a link) keeps its address and state.
        keepVisit: route !== routeSeq,
      });
      readerAdvanced(tokens.get(id), route);
      trashedIds.push(id);
    } catch (err) {
      lastError = err;
    }
  }

  if (session.left()) return;
  if (trashedIds.length === 0 && lastError) {
    // "Post unavailable" explains a rejected Trash of a lost post better than its error.
    if (state.notice.text !== POST_UNAVAILABLE) dispatch({ type: "NOTICE_ERROR", text: lastError?.message || "Failed to move to Trash." });
    return;
  }
  if (trashedIds.length > 0) {
    dispatch({
      type: "NOTICE_INFO",
      text: (targets.length === 1 ? "Moved to Trash." : `Moved ${trashedIds.length} ${trashedIds.length === 1 ? "thread" : "threads"} to Trash.`) +
        unchangedNote(targets.length - trashedIds.length, lastError),
      undo: { kind: "restore_threads", ids: trashedIds },
    });
  }
}

async function restoreThreads(targets) {
  const session = commandSession();
  let okCount = 0;
  let lastError = null;
  const visits = new Map(targets.map(id => [id, readerActing(id)]));
  for (const id of targets) {
    const stopped = session.stopped();
    if (stopped) {
      readerActed(id, false, visits.get(id));
      lastError ??= stopped;
      continue;
    }
    try {
      await api.restoreThread(id);
      readerActed(id, true, visits.get(id));
      if (session.left()) continue;
      dispatch({ type: "THREAD_RESTORED", id });
      okCount += 1;
    } catch (err) {
      readerActed(id, false, visits.get(id));
      lastError = err;
    }
  }
  if (session.left()) return;
  if (okCount === 0 && lastError) {
    dispatch({ type: "NOTICE_ERROR", text: lastError?.message || "Restore failed." });
  } else if (okCount > 0) {
    dispatch({
      type: lastError ? "NOTICE_ERROR" : "NOTICE_INFO",
      text: (targets.length === 1 ? "Restored from Trash." : `Restored ${okCount} ${okCount === 1 ? "thread" : "threads"}.`) +
        unchangedNote(targets.length - okCount, lastError),
    });
  }
}

async function purgeThread(id) {
  const token = advanceToken(state, id, { type: 'THREAD_PURGED', id });
  const visit = readerActing(id, 'trash');
  const route = routeSeq;
  const session = commandSession();
  try {
    try {
      await api.purgeThread(id);
    } catch (err) {
      readerActed(id, false, visit);
      throw err;
    }
    readerActed(id, true, visit);
    if (session.left()) return;
    pendingPurgeId = null;
    dispatch({ type: "THREAD_PURGED", id, keepVisit: route !== routeSeq });
    readerAdvanced(token, route);
    dispatch({ type: "NOTICE_INFO", text: "Deleted permanently." });
  } catch (err) {
    noticeFailure(err, "Permanent delete failed.");
  }
}

async function refreshTrash() {
  const read = trashReads.start();
  try {
    const res = await api.listTrash();
    if (state.sync.tag === 'AuthRequired' || !read.show()) return;
    dispatch({ type: "TRASH_LOADED", threads: res?.threads || [] });
  } catch (err) {
    if (err?.status !== 401 && err?.status !== 403 && err?.status !== 404) {
      // Non-fatal: keep active threads usable even if Trash endpoint is unavailable.
    }
  }
}

async function refreshPeers() {
  // An older roster must not revive a listener after a disconnect.
  const read = peerReads.start();
  try {
    const peers = await api.listPeers();
    if (state.sync.tag === 'AuthRequired' || !read.show()) return;
    dispatch({ type: "PEERS_LOADED", peers });
  } catch (error) {
    if (read.isNewest() && error?.status !== 401 && error?.status !== 403) {
      console.warn("Could not refresh peers.");
    }
  }
}

async function refreshViewer() {
  const read = viewerReads.start();
  try {
    const viewer = await api.getMe();
    if (!viewer || state.sync.tag === 'AuthRequired' || !read.show()) return;
    dispatch({ type: 'VIEWER_LOADED', viewer });
    void profilePhotos?.refresh(viewer);
  } catch (error) {
    if (!read.isNewest()) return;
    if (error?.status === 401 || error?.status === 403) profilePhotos?.clear();
    else console.warn('Could not refresh the signed-in profile.');
  }
}

async function refreshPasswordStatus() {
  passwordReadAt = performance.now();
  const read = passwordReads.start();
  try {
    const status = await api.getPasswordStatus();
    if (state.sync.tag === 'AuthRequired') return;
    if (read.show()) dispatch({ type: "PASSWORD_STATUS_UPDATED", ...normalizePasswordStatus(status) });
  } catch (error) {
    if (read.isNewest() && error?.status !== 404 && error?.status !== 401 && error?.status !== 403) {
      console.warn("Could not refresh password status.");
    }
  }
}

async function refreshActivity(type = 'REFRESH') {
  if (state.sync.tag === 'AuthRequired') return;
  const request = Symbol();
  activityList = transitionLibrary(activityList, { type, request });
  const current = () => activityList.tag === 'Loading' && activityList.request === request;
  if (!current()) return;
  const offset = activityList.before ?? 0;
  if (type !== 'REFRESH' && state.view.tag === 'Agents') renderAgentsView();
  let activity = state.activity;
  try {
    const raw = await api.getActivity(offset ? { offset } : {});
    if (!current()) return;
    const page = mergeActivityPage(activityPage, raw ?? [], offset);
    const normalized = normalizeActivityPayload(page.items, state.peers);
    if (demoMode && Array.isArray(raw?.peers)) dispatch({ type: 'PEERS_LOADED', peers: raw.peers });
    activityPage = page;
    activity = normalized.items;
  } catch (error) {
    if (!current()) return;
    if (![401, 403].includes(error?.status)) console.warn('Could not refresh activity.');
    const again = activityList.again;
    activityList = transitionLibrary(activityList, { type: 'FAILED', request });
    if (state.view.tag === 'Agents') renderAgentsView();
    if (again) void refreshActivity();
    return;
  }
  const again = activityList.again;
  activityList = transitionLibrary(activityList, { type: 'ANSWERED', request, next: activityPage.next });
  dispatch({ type: 'ACTIVITY_LOADED', activity });
  if (again) void refreshActivity();
}

/** `live`: an event asked for this list. It does not cancel a slow list that still runs. */
// The topics that a live event named since the page last asked for their posts.
const staleTimelines = new Set();
let allTimelinesStale = false;
function noteTimelineEvent(name, threadId) {
  if (threadId) staleTimelines.add(threadId);
  // An event of an agent says nothing about a topic. Any other event without a topic can be about all of them.
  else if (!PEER_EVENTS.has(name)) allTimelinesStale = true;
}
/** Keeps the posts of the topics that no event named and whose row is the same. A list of the reader keeps none. */
function forgetOldTimelines(rows, live) {
  if (!live || allTimelinesStale) {
    messagesLoadedFor.clear();
    // The answers that are on their way can be older than the event.
    for (const id of artifactLoadsInFlight) staleTimelines.add(id);
    allTimelinesStale = false;
    return;
  }
  const shown = new Map(state.threads.map(t => [t.id, t]));
  const next = new Map(rows.map(t => [t.id, t]));
  for (const id of messagesLoadedFor) {
    const [before, after] = [shown.get(id), next.get(id)];
    const same = before && after && before.updated_at === after.updated_at && before.message_count === after.message_count;
    if (staleTimelines.has(id) || !same) messagesLoadedFor.delete(id);
  }
  for (const id of artifactLoadsInFlight) {
    const [before, after] = [shown.get(id), next.get(id)];
    const same = before && after && before.updated_at === after.updated_at && before.message_count === after.message_count;
    if (!same) staleTimelines.add(id);
  }
}

// Password status renders only in Settings, so live bursts elsewhere skip it.
// Viewer profile still checks on live refreshes so a principal switch clears drafts at once.
const PASSWORD_FRESH_MS = 10_000;
let passwordReadAt = -Infinity;
function refreshProfile(live) {
  void refreshViewer();
  if (live && state.view.tag !== 'Settings' && performance.now() - passwordReadAt < PASSWORD_FRESH_MS) return;
  passwordReadAt = performance.now();
  void refreshPasswordStatus();
}

async function refreshThreads({ withFleet = true, live = false } = {}) {
  if (state.sync.tag === 'AuthRequired') return;
  if (!live) listReads.discard();
  // This request already covers events received before it started.
  const covered = liveRefresh.listStarted();
  if (covered) {
    withFleet ||= covered.activity;
    refreshOpenContent();
  }
  const read = listReads.start();
  listRetry.started();
  try {
    const rows = await api.listThreads();
    if (!read.isCurrent()) return;
    const target = postLink.tag !== 'Missing' && postLink.target;
    if (target && !rows.some(t => t.id === target.threadId)) {
      // A link can outlive the first page of summaries. Recheck on live refresh
      // so losing the reader's row cannot silently select a different thread.
      const extra = await api.getThread(target.threadId).catch(error => {
        if (error?.status === 404 || error?.status === 405) return null;
        throw error;
      });
      if (!read.isCurrent()) return;
      if (postLink.target === target && extra?.id === target.threadId && extra.trashed_at == null) rows.push(extra);
    }
    if (formSubmitsInFlight.size > 0) {
      liveRefresh.listDropped(withFleet);
      return;
    }
    const newest = read.isNewest();
    read.show();
    if (newest) listRetry.stop();
    const { threads, kept } = topicChanges.merge(rows, read.number, state.threads);
    if (kept) scheduleSseRefresh(false);
    // The live update can beat both the snooze response and the row animation.
    // Leave the visited post before selection advances, not on a cold link.
    // Only the reader's own accepted Snooze from this visit ends it; a pending one
    // decides when it finishes; a newer visit stays.
    const snoozedHere = target && postLink.target === target && postLink.tag !== 'Waiting' &&
      state.view.tag === 'Mail' && ['inbox', 'artifacts'].includes(state.view.filter) &&
      threads.some(t => t.id === target.threadId && t.record?.state?.phase === 'snoozed');
    const snoozeWaits = snoozedHere && !acceptedExplains(target, 'snooze') && pendingExplains(target, 'snooze');
    if (snoozedHere && acceptedExplains(target, 'snooze')) leavePost(true, true);
    if (snoozeWaits) deferredPostEffects.set(target, { effect: 'snooze', serial: state.chosenSerial ?? 0 });
    forgetOldTimelines(threads, live);
    dispatch({ type: "THREADS_LOADED", threads });
    if (postLink.tag === 'Waiting' && !target) missingPost(null);
    if (target && postLink.target === target) {
      if (!threads.some(t => t.id === target.threadId && t.trashed_at == null)) {
        missingPost(target);
      } else if (!snoozeWaits && (postLink.tag === 'Waiting' || activeThreadOf(state)?.id !== target.threadId)) {
        postLink = nextPostLink(postLink, { type: postLink.tag === 'Waiting' ? 'OPEN' : 'REOPEN', target });
        dispatch({ type: 'OPEN_THREAD', id: target.threadId, postVisit: true });
      }
    }
    if (!demoMode) {
      const completed = new Set(threads.filter(t => !isRequest(t)).map(t => t.id));
      void initPush({ api }).reconcile(completed);
    }
    // A successful list request cannot prove that a newly opened stream works.
    // An older list cannot prove that the newest one did not fail.
    if (newest && (
      state.sync.tag === "Offline" ||
      state.sync.tag === "Error" ||
      state.sync.tag === "Reconnecting"
    )) {
      if (unsubscribeEvents?.isStable?.()) {
        dispatch({ type: "SYNC_LIVE", cursor: state.sync.cursor || 1 });
      } else if (unsubscribeEvents?.isOpen?.()) {
        if (state.sync.tag === 'Error') dispatch({ type: 'SYNC_RECONNECTING' });
      } else if (typeof unsubscribeEvents?.retry === "function") {
        unsubscribeEvents.retry();
      } else {
        reconnectEvents();
      }
    }
    void refreshTrash();
    if (withFleet) {
      void refreshPeers();
      void refreshActivity();
    }
    refreshProfile(live);
    void applyPendingDeepLink();
  } catch (err) {
    // The API client ended a refused session before this, and its lists with it.
    if (err?.sessionEnded || !read.isCurrent()) return;
    if (!read.isNewest()) {
      // The list that runs now reports the state of the connection.
    } else if (typeof unsubscribeEvents?.isOpen === "function" && unsubscribeEvents.isOpen()) {
      // Keep the healthy SSE stream intact; surface a clickable sync error without triggering a reconnect loop.
      dispatch({ type: "SYNC_ERROR", error: err?.message || "Failed to load threads" });
      // An open stream can stay quiet, and then no event asks for the list again.
      listRetry.failed();
    } else if (state.sync.tag !== "Reconnecting" && state.sync.tag !== "Connecting") {
      dispatch({ type: "SYNC_OFFLINE", error: err?.message || "Failed to load threads" });
    }
  }
}

async function loadAdminConsoleData() {
  const sequence = ++adminReadSequence;
  adminState = { ...adminState, tag: "Loading", devicesError: null, tokensError: null };
  if (state.view.tag === "Settings") renderSettingsAdminSlots();

  const [devRes, tokRes, statusRes] = await Promise.allSettled([
    api.listPendingDevices(),
    api.listTokens(),
    api.getAdminStatus(),
  ]);
  if (sequence !== adminReadSequence) return;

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

function scheduleSseRefresh(needsActivity) {
  if (state.sync.tag !== 'AuthRequired') liveRefresh.changed(needsActivity);
}

function runLiveRefresh({ activity }) {
  // Coalesce peer updates with the thread burst. The fleet stays independent of a slow thread fetch.
  void refreshThreads({ withFleet: false, live: true });
  refreshOpenContent();
  if (activity || state.view.tag === "Agents") refreshFleet();
}

const PEER_EVENTS = new Set([
  "peer_activity",
  "peer_message",
  "peer_updated",
  "peer_send",
  "peer_ask",
  "peer_reply",
  "ask_replied",
  "ask_failed",
  "federation_peer_send",
  "federation_peer_ask",
  "federation_peer_reply",
]);
// Outside Agents only the number of agents shows, so a busy fleet is read at the first event and then at this pace.
const FLEET_PACE_MS = 400;
let fleetReadAt = -Infinity;
let fleetTimer = null;
function refreshFleet() {
  const wait = state.view.tag === "Agents" ? 0 : fleetReadAt + FLEET_PACE_MS - performance.now();
  if (wait > 0) {
    fleetTimer ??= window.setTimeout(refreshFleet, wait);
    return;
  }
  window.clearTimeout(fleetTimer);
  fleetTimer = null;
  if (state.sync.tag === "AuthRequired") return;
  fleetReadAt = performance.now();
  void refreshPeers();
  void refreshActivity();
}

/** The list of topics does not refresh the library, nor a file that is open without its thread. */
function refreshOpenContent() {
  void refreshOpenFile();
  if (state.view.tag === "Library") void library?.refresh();
}

let offlineVersionCheckTimer = null;

function stopEvents() {
  unsubscribeEvents?.();
  unsubscribeEvents = null;
  listRetry.stop();
  liveRefresh.stop();
  window.clearTimeout(offlineVersionCheckTimer);
  window.clearTimeout(highlightAgentTimer);
  offlineVersionCheckTimer = highlightAgentTimer = null;
  // Its timer is gone, so nothing else ends the highlight.
  if (state.highlightedAgent !== null) dispatch({ type: "HIGHLIGHT_AGENT", handle: null });
}

/** A file that is open without its thread gets its new revision here. */
async function refreshOpenFile() {
  const { view } = state;
  const open = view.tag === "Artifact" && view.phase === "Ready" ? view.artifact : null;
  if (!isStageArtifact(open) || open.artifact_rev !== open.current_rev) return;
  try {
    const raw = await api.getArtifact(view.id);
    if (!((raw?.artifact ?? raw)?.current_rev > open.current_rev)) return;
    const next = await hydrateNormalizedArtifact(raw);
    if (next && state.view.tag === "Artifact" && state.view.artifact === open) dispatch({ type: "ARTIFACT_LOADED", id: view.id, artifact: next });
  } catch (error) {
    console.warn("The open file was not checked for a new revision.", error?.status);
  }
}

function reconnectEvents() {
  stopEvents();
  unsubscribeEvents = api.subscribeEvents({
    onConnecting: () => dispatch({ type: "SYNC_CONNECTING" }),
    onReconnecting: () => dispatch({ type: "SYNC_RECONNECTING" }),
    // An HTTP retry can finish after the initial Open but before the next beat.
    onStable: cursor => {
      if (state.sync.tag === 'Reconnecting') dispatch({ type: 'SYNC_LIVE', cursor });
    },
    onLive: (cursor, meta) => {
      if (offlineVersionCheckTimer !== null) {
        window.clearTimeout(offlineVersionCheckTimer);
        offlineVersionCheckTimer = null;
      }
      dispatch({ type: "SYNC_LIVE", cursor });
      // A new subscription starts at the hub's current head. Even the first open
      // can miss changes since the initial HTTP read. Fold the gap into the first burst.
      if (meta?.opened && !demoMode) {
        allTimelinesStale = true;
        dispatch({ type: "TIMELINES_CHANGED" });
        scheduleSseRefresh(meta.reconnected);
      }
      if (meta?.reconnected && !demoMode) {
        void forumReceipts?.refresh();
        void uiVersion.checkServerVersionNow();
      }
    },
    onOffline: (error) => {
      dispatch({ type: "SYNC_OFFLINE", error });
      if (!demoMode && offlineVersionCheckTimer === null) {
        offlineVersionCheckTimer = window.setTimeout(() => {
          offlineVersionCheckTimer = null;
          void uiVersion.checkServerVersionNow({ force: true });
        }, 1800);
      }
    },
    onEvent: (_payload, eventName) => {
      if (eventName === 'channel_updated' || eventName === 'work_updated') return; // Mail does not show channels.
      if (_payload?.thread_id && (eventName === 'thread_updated' || eventName === 'thread_reply' && _payload.notify_peer)) {
        void forumReceipts?.refresh(_payload.thread_id);
      }
      noteTimelineEvent(eventName, _payload?.thread_id);
      // The post count stays the same, so an open conversation cannot see these in the list.
      if (eventName === "message_reaction" || eventName === "thread_read") dispatch({ type: "TIMELINES_CHANGED", threadId: _payload?.thread_id });
      if (eventName === "resync") dispatch({ type: "TIMELINES_CHANGED" });
      if (eventName === "peer_activity") {
        const activeHandle = _payload?.actor_handle || _payload?.phase || null;
        if (typeof activeHandle === "string" && activeHandle.trim()) {
          dispatch({ type: "HIGHLIGHT_AGENT", handle: activeHandle.trim() });
          if (highlightAgentTimer) clearTimeout(highlightAgentTimer);
          highlightAgentTimer = setTimeout(() => {
            highlightAgentTimer = null;
            dispatch({ type: "HIGHLIGHT_AGENT", handle: null });
          }, 3500);
        }
      }
      const needsActivity =
        eventName === "resync" ||
        PEER_EVENTS.has(eventName) ||
        eventName === "federation_thread_handoff" ||
        eventName === "form_answered" ||
        eventName === "delivery_updated" ||
        eventName === "thread_reply" ||
        eventName === "thread_read" ||
        eventName === "thread_updated";
      scheduleSseRefresh(needsActivity);
    },
  });
}

/** The credentials changed or came back. From here, the answers to older requests say nothing about the session. */
function startSession() {
  api.beginSession();
  resetThreadLoads();
  reconnectEvents();
  return refreshThreads();
}

function showCount(badge, count, context) {
  if (!badge) return;
  setHidden(badge, count === 0);
  setText(badge, count ? String(count) : '');
  setAttr(badge, 'title', count ? count + ' ' + context : '');
}

/** The library, or one artifact that has no thread. Both belong to Artifacts in the navigation. */
const showsOnlyArtifacts = () => state.view.tag === 'Library' || state.view.tag === 'Artifact';

function renderSidebar(counts) {
  const onlinePeers = state.peers.filter(peer => peer.status === 'online').length;
  const artifactsActive = showsOnlyArtifacts();
  const mailActive = state.view.tag === 'Mail' || state.view.tag === 'Thread' || artifactsActive;
  const agentsActive = state.view.tag === 'Agents';
  for (const [button, active] of [[dom.mailNavBtn, mailActive], [dom.agentsNavBtn, agentsActive]]) {
    button.classList.toggle('is-active', active);
    setAttr(button, 'aria-current', active ? 'page' : 'false');
  }
  for (const badge of [dom.mailNavBadge, dom.mobileTabMailBadge]) {
    showCount(badge, counts.inbox, counts.inbox === 1 ? 'Inbox item' : 'Inbox items');
  }
  showCount(dom.mobileTabArtifactsBadge, counts.artifacts, 'unread');
  for (const badge of [dom.agentsNavBadge, dom.mobileTabAgentsBadge]) {
    showCount(badge, onlinePeers, 'online');
  }

  const settingsActive = state.view.tag === "Settings";
  const searchActive = state.view.tag === "Search";
  dom.settingsNavBtn.classList.toggle("is-active", settingsActive);
  setAttr(dom.settingsNavBtn, "aria-current", settingsActive ? "page" : "false");

  // Mobile 1-thumb bottom tab bar sync
  if (dom.mobileTabBar) {
    const authGate = isSignedOut(state) && state.view.tag !== "Settings";
    dom.mobileTabBar.hidden = authGate;
    const activeTab = mailActive
      ? (artifactsActive || activeMailFilter(state) === "artifacts" ? "artifacts" : "mail")
      : agentsActive
        ? "agents"
        : searchActive
          ? "search"
          : settingsActive
            ? "settings"
            : null;
    for (const btn of dom.mobileTabBar.querySelectorAll("[data-mobile-tab]")) {
      const isCur = btn.dataset.mobileTab === activeTab;
      btn.classList.toggle("is-active", isCur);
      setAttr(btn, "aria-current", isCur ? "page" : "false");
    }
  }

  syncViewerProfile(ensureSidebarOwnerButton(), 28);

  const syncDisplay = syncDisplayOf(state.sync);
  // The sign-in page says it already. In Settings, this is the way back to that page.
  if (state.sync.tag === "AuthRequired" && state.view.tag !== "Settings") syncDisplay.visible = false;
  for (const badge of [dom.syncBadge, dom.mobileSyncPill]) {
    if (!badge) continue;
    setAttr(badge, "data-sync", syncDisplay.attr);
    setText(badge, syncDisplay.text);
    setHidden(badge, !syncDisplay.visible);
  }
  if (dom.sidebarFoot) setHidden(dom.sidebarFoot, !syncDisplay.visible);

  dom.mainColumn.inert = state.drawerOpen;
  dom.sidebar.inert = !isWideViewport() && !state.drawerOpen;
  dom.sidebar.classList.toggle("is-open", state.drawerOpen);
  dom.sidebar.setAttribute("aria-hidden", String(dom.sidebar.inert));
  dom.backdrop.hidden = !state.drawerOpen;
  dom.menuBtn.setAttribute("aria-expanded", state.drawerOpen ? "true" : "false");
}

function syncNavigationFocus(prev, focused) {
  if (state.palette.tag === "Open") return;
  profilePopover.close();
  if (state.drawerOpen) {
    dom.drawerCloseBtn.focus({ preventScroll: true });
    return;
  }
  if (!prev.drawerOpen && !dom.sidebar.contains(focused) && !dom.mobileTabBar.contains(focused) && focused !== dom.menuBtn) return;
  if (isWideViewport() && dom.sidebar.contains(focused) && focused !== dom.drawerCloseBtn) return;
  const target = state.viewport === "phone"
    ? dom.mobileTabBar.querySelector('[aria-current="page"]') || dom.mobileTabBar.querySelector('[data-mobile-tab="mail"]')
    : state.viewport === "tablet"
      ? (state.view.tag === "Artifact" ? dom.mainContent.querySelector(".standalone-back-btn") : dom.menuBtn)
    : dom.sidebar.querySelector('[aria-current="page"]') || dom.headerSearchBtn;
  target?.focus({ preventScroll: true });
}

// Keyed filter bar DOM cache (mounted once, patched in place — 0 nodes removed across switches/SSE)
let filterBarNodes = null;
function ensureMailFilterBarNodes() {
  if (filterBarNodes) return filterBarNodes;
  const tabsWrap = el("div", "mail-filter-tabs");
  const pills = new Map();
  for (const filter of MAIL_FILTERS) {
    const btn = el("button", "mail-filter-pill");
    btn.type = "button";
    btn.dataset.mailFilter = filter;
    const labelSpan = el("span", "mail-filter-label", MAIL_FILTER_LABELS[filter]);
    const countSpan = el("span", "mail-filter-count");
    countSpan.hidden = true;
    btn.append(icon(...MAIL_FILTER_ICONS[filter]), labelSpan, countSpan);
    btn.addEventListener("click", () => (filter === "artifacts" ? openArtifacts() : dispatch({ type: "NAVIGATE_MAIL", filter })));
    tabsWrap.append(btn);
    pills.set(filter, { btn, countSpan });
  }
  const selectToggle = el("button", "btn btn-quiet mail-select-toggle-btn", "Select");
  selectToggle.type = "button";
  selectToggle.addEventListener("click", () => {
    if (isBulkSelecting(state)) {
      dispatch({ type: "BULK_MODE_EXIT" });
    } else {
      dispatch({ type: "BULK_MODE_ENTER" });
    }
  });
  const layoutToggle = el("button", "btn btn-quiet icon-btn artifacts-layout-btn");
  layoutToggle.type = "button";
  layoutToggle.addEventListener("click", () => openArtifacts(state.view.tag === "Library" ? "list" : "grid"));
  dom.topbarRight.prepend(selectToggle, layoutToggle);
  filterBarNodes = { tabsWrap, pills, selectToggle, layoutToggle };
  return filterBarNodes;
}

/** Artifacts have two layouts: the list with its reader, and the grid. The last choice stays. */
function openArtifacts(layout) {
  try {
    if (layout) window.localStorage.setItem(ARTIFACTS_LAYOUT_STORAGE_KEY, layout);
    layout ??= window.localStorage.getItem(ARTIFACTS_LAYOUT_STORAGE_KEY);
  } catch (error) {
    console.warn("Could not use the saved layout.", error.name);
  }
  dispatch(layout === "grid" ? { type: "OPEN_LIBRARY" } : { type: "NAVIGATE_MAIL", filter: "artifacts" });
}

function renderLayoutToggle({ layoutToggle }, inLibrary) {
  layoutToggle.hidden = isSignedOut(state) || !inLibrary && (state.view.tag !== "Mail" || state.view.filter !== "artifacts" || isBulkSelecting(state));
  const label = inLibrary ? "Show as list" : "Show as grid";
  if (layoutToggle.title === label) return;
  layoutToggle.title = label;
  layoutToggle.setAttribute("aria-label", label);
  layoutToggle.replaceChildren(icon(...(inLibrary ? MAIL_FILTER_ICONS.all : KIND_ICONS.gallery)));
}

// The same nodes serve both layouts, so a filter keeps its focus and its count when the window
// changes size. In the sidebar the filters are navigation; above the list they are tabs.
function placeNavigation() {
  const wide = isWideViewport();
  const { tabsWrap, pills } = ensureMailFilterBarNodes();
  const host = wide ? dom.mailNavSlot : dom.mailFilterBar;
  if (tabsWrap.parentNode !== host) {
    host.append(tabsWrap);
    for (const { btn } of pills.values()) {
      if (wide) { btn.removeAttribute("role"); btn.removeAttribute("aria-selected"); }
      else { btn.setAttribute("role", "tab"); btn.removeAttribute("aria-current"); }
    }
  }
  dom.mailNavSlot.hidden = !wide;
  dom.mailNavBtn.hidden = wide;
  const searchHost = wide ? dom.sidebarSearch : dom.topbarRight;
  if (dom.headerSearchBtn.parentNode !== searchHost) searchHost.append(dom.headerSearchBtn, dom.headerPaletteBtn);
}

function syncMarkAllRead() {
  dom.markArtifactsRead.disabled = unresolvedLink() || state.artifactReads.tag === 'Saving';
}

function renderMailFilterBar(counts) {
  if (!dom.mailFilterBar) return;
  const nodes = ensureMailFilterBarNodes();
  placeNavigation();
  const isMailContext = !isSignedOut(state) && state.view.tag === "Mail";
  const current = activeMailFilter(state);
  const isSelecting = isBulkSelecting(state);

  if (dom.listHeader) {
    dom.listHeader.hidden = !isMailContext;
  }
  // The tab bar of a phone has its own tab for artifacts.
  const ownTab = state.viewport === "phone";
  nodes.pills.get("artifacts").btn.hidden = ownTab;
  dom.mailFilterBar.hidden = !isMailContext || isSelecting || (ownTab && current === "artifacts");
  dom.markArtifactsRead.hidden = !isHumanViewer(state.viewer) || !isMailContext || isSelecting || current !== 'artifacts' || !counts.artifacts;
  syncMarkAllRead();
  nodes.selectToggle.hidden = !isMailContext;
  const inLibrary = state.view.tag === "Library";
  renderLayoutToggle(nodes, inLibrary);
  const inMail = isMailContext || state.view.tag === "Thread";
  const list = visibleThreads(state);

  for (const filter of MAIL_FILTERS) {
    const entry = nodes.pills.get(filter);
    if (!entry) continue;
    const active = showsOnlyArtifacts() ? filter === "artifacts" : inMail && current === filter;
    const count = filter === 'all' || filter === 'trash' ? 0 : counts[filter];
    entry.btn.classList.toggle("is-active", active);
    setAttr(entry.btn, isWideViewport() ? "aria-current" : "aria-selected", active ? (isWideViewport() ? "page" : "true") : "false");
    showCount(entry.countSpan, count, filter === 'artifacts' ? 'unread' : MAIL_FILTER_LABELS[filter]);
  }

  if (!isMailContext) return;
  const showSelect = current !== "trash" && list.length > 0;
  nodes.selectToggle.hidden = !showSelect;
  nodes.selectToggle.classList.toggle("is-active", isSelecting);
  nodes.selectToggle.setAttribute("aria-pressed", isSelecting ? "true" : "false");
  const toggleText = isSelecting ? "Done" : "Select";
  if (nodes.selectToggle.textContent !== toggleText) {
    nodes.selectToggle.textContent = toggleText;
  }
}

function renderHeader() {
  const filter = activeMailFilter(state);
  const mobileThread = state.view.tag === "Thread";
  const isStandaloneArtifact = state.view.tag === "Artifact";
  const signedOut = isSignedOut(state);
  const authGate = signedOut && state.view.tag !== "Settings";


  if (dom.mobileBackBtn) {
    dom.mobileBackBtn.hidden = authGate || (!mobileThread && !isStandaloneArtifact);
    if (dom.mobileBackLabel) {
      const lbl = nameOfBack();
      if (dom.mobileBackLabel.textContent !== lbl) dom.mobileBackLabel.textContent = lbl;
      dom.mobileBackBtn.setAttribute('aria-label', lbl === 'Back' ? lbl : `Back to ${lbl}`);
    }
  }
  if (dom.menuBtn) {
    dom.menuBtn.hidden = mobileThread || isStandaloneArtifact || authGate;
  }

  if (dom.headerPaletteBtn) {
    dom.headerPaletteBtn.hidden = signedOut;
  }
  if (dom.headerSearchBtn) {
    dom.headerSearchBtn.hidden = signedOut;
  }

  dom.toZeroCounter.hidden = true;
  let nextTitle = "Inbox";
  if (authGate) {
    nextTitle = "";
  } else if (state.view.tag === "Mail") {
    nextTitle = MAIL_FILTER_LABELS[filter] || "Inbox";
  } else if (state.view.tag === "Thread" || state.view.tag === "Artifact") {
    nextTitle = "";
  } else if (state.view.tag === "Agents") {
    nextTitle = "Agents";
  } else if (state.view.tag === "Search") {
    nextTitle = "Search";
  } else if (state.view.tag === "Settings") {
    nextTitle = "Settings";
  } else if (state.view.tag === "Library") {
    nextTitle = "Artifacts";
  }
  dom.pageTitle.hidden = nextTitle === "";
  dom.pageTitle.classList.toggle('show-mark', state.view.tag === 'Mail' && !authGate);
  if (dom.pageTitle.textContent !== nextTitle) {
    dom.pageTitle.textContent = nextTitle;
  }

  const noticeSig =
    state.notice.tag === "None"
      ? "none"
      : `${state.notice.tag}:${state.notice.text}:${state.notice.undo?.kind || ""}:${state.notice.undo?.threadId || ""}:${(state.notice.undo?.ids || []).join(",")}:${state.afterSend.tag}`;
  if (noticeSig === lastNoticeSig) return;
  lastNoticeSig = noticeSig;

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

    } else if (state.notice.tag === "Info" && state.notice.undo?.kind === "reload_ui") {
      const reloadBtn = el("button", "btn btn-primary notice-undo-btn", "Refresh now");
      reloadBtn.type = "button";
      reloadBtn.addEventListener("click", () => uiVersion.reloadNow());
      actions.append(reloadBtn);
    }
    const dismiss = el("button", "btn btn-quiet notice-dismiss", "Dismiss");
    dismiss.type = "button";
    dismiss.addEventListener("click", () => dispatch({ type: "NOTICE_CLEAR" }));
    actions.append(dismiss);
    dom.noticeBar.replaceChildren(el("span", "notice-text", state.notice.text), actions);
  }
}

// Keyed bulk bar (mounted once inside #list-header, exact height swap with #mail-filter-bar)
function selectionCommand(label, path) {
  const button = el('button', 'btn btn-quiet bulk-command');
  button.type = 'button';
  button.title = label;
  button.setAttribute('aria-label', label);
  button.append(lineIcon(path), el('span', null, label));
  return button;
}

let bulkBarNodes = null;
function ensureBulkBarNodes() {
  if (bulkBarNodes) return bulkBarNodes;
  const countEl = el("span", "bulk-count", "Select threads");
  const actionsEl = el("div", "bulk-actions");

  const snoozeBtn = selectionCommand('Snooze', 'M21 12a9 9 0 1 1-9-9 9 9 0 0 1 9 9M12 7v5l3 2');
  snoozeBtn.addEventListener("click", () => void runBulkCommand([...state.selectedIds], "snooze"));

  const trashBtn = selectionCommand('Trash', 'M4 6h16M9 6V3h6v3M6 6l1 15h10l1-15M10 10v7m4-7v7');
  trashBtn.classList.add('btn-danger');
  trashBtn.addEventListener("click", () => void runBulkCommand([...state.selectedIds], "trash"));

  const selectAllBtn = el("button", "btn btn-quiet", "Select all");
  selectAllBtn.type = "button";
  selectAllBtn.addEventListener("click", () => dispatch({ type: "BULK_SELECT_ALL" }));

  const clearBtn = el("button", "btn btn-quiet", "Clear");
  clearBtn.type = "button";
  clearBtn.addEventListener("click", () => dispatch({ type: "BULK_CLEAR" }));

  const doneBtn = el("button", "btn btn-quiet", "Done");
  doneBtn.type = "button";
  doneBtn.addEventListener("click", () => dispatch({ type: "BULK_MODE_EXIT" }));

  let bulkButtonsSig = "";
  const syncButtons = (hasSelection, allSelected) => {
    const nextSig = `${hasSelection ? 1 : 0}:${allSelected ? 1 : 0}`;
    if (nextSig === bulkButtonsSig) return;
    bulkButtonsSig = nextSig;
    const nextBtns = [];
    if (hasSelection) {
      nextBtns.push(snoozeBtn, trashBtn);
      if (!allSelected) nextBtns.push(selectAllBtn);
      nextBtns.push(clearBtn);
    } else {
      if (!allSelected) nextBtns.push(selectAllBtn);
      nextBtns.push(doneBtn);
    }
    actionsEl.replaceChildren(...nextBtns);
  };

  dom.bulkBar.replaceChildren(countEl, actionsEl);
  bulkBarNodes = { countEl, actionsEl, syncButtons };
  return bulkBarNodes;
}

function renderBulkBar(bucket) {
  const isSelecting = bucket !== "trash" && isBulkSelecting(state);
  if (!isSelecting) {
    dom.bulkBar.hidden = true;
    return;
  }

  const nodes = ensureBulkBarNodes();
  dom.bulkBar.hidden = false;
  const hasSelection = state.selectedIds.length > 0;
  const allVisible = visibleThreads(state);
  const allSelected = allVisible.length > 0 && state.selectedIds.length >= allVisible.length;

  const countText = hasSelection ? `${state.selectedIds.length} selected` : "Select threads";
  if (nodes.countEl.textContent !== countText) {
    const count = hasSelection ? String(state.selectedIds.length) : '';
    nodes.countEl.replaceChildren(count, el('span', null, hasSelection ? ' selected' : countText));
    nodes.countEl.setAttribute('aria-label', countText);
    nodes.countEl.classList.toggle('has-count', hasSelection);
  }
  nodes.syncButtons(hasSelection, allSelected);
}

// Keyed thread list DOM cache (zero teardown on SSE bursts, selection, or checkbox toggle)
const threadRowMap = new Map();
function clearThreadRows() {
  for (const { li } of threadRowMap.values()) li.remove();
  threadRowMap.clear();
}
let threadListUl = null;
let threadListEmptyEl = null;

function createRowCheckBtn(threadId, title) {
  const checkBtn = el("button", "row-check-btn");
  checkBtn.type = "button";
  checkBtn.setAttribute("role", "checkbox");
  checkBtn.setAttribute("aria-checked", "false");
  checkBtn.setAttribute("aria-label", `Select ${title}`);
  const box = el("span", "row-check-box");
  box.append(makeCheckSvg());
  checkBtn.append(box);
  checkBtn.addEventListener("click", (e) => {
    e.stopPropagation();
    dispatch({ type: "BULK_TOGGLE", id: threadId });
  });
  return checkBtn;
}

function buildThreadRowEntry(threadId) {
  const li = el("li", "thread-row");
  li.dataset.threadId = threadId;

  const topWrap = el("div", "thread-row-top-wrap");
  const mainBtn = el("button", "thread-row-main");
  mainBtn.type = "button";
  mainBtn.addEventListener("click", () => {
    if (isBulkSelecting(state)) {
      dispatch({type: 'BULK_TOGGLE', id: threadId});
    } else if (isWideViewport()) {
      dispatch({ type: "SELECT_THREAD", id: threadId });
    } else {
      dispatch({ type: "OPEN_THREAD", id: threadId });
    }
  });

  const lead = el("span", "thread-lead");
  const top = el("div", "thread-row-top");
  const titleEl = el("span", "thread-title");
  const ageWrap = el("div", "thread-age-wrap");
  const unreadDot = el("span", "unread-dot");
  unreadDot.setAttribute("aria-label", "Unread");
  unreadDot.hidden = true;
  const ageEl = el("span", "meta-text");
  ageWrap.append(unreadDot, ageEl);
  top.append(titleEl, ageWrap);

  const metaEl = el("div", "thread-row-meta");
  metaEl.hidden = true;

  const summaryEl = el("p", "thread-summary");
  summaryEl.hidden = true;

  const details = el('div', 'thread-row-details');
  details.append(metaEl, summaryEl);
  const text = el('div', 'thread-row-text');
  text.append(top, details);
  mainBtn.append(lead, text);
  topWrap.append(mainBtn);
  const heading = el("h2", "queue-heading");
  heading.hidden = true;
  li.append(heading, topWrap);

  return {
    li,
    heading,
    topWrap,
    checkBtn: null,
    mainBtn,
    lead,
    leadSig: "",
    titleEl,
    unreadDot,
    ageEl,
    metaEl,
    summaryEl,
    trashControls: null,
    metaSig: "",
    trashSig: "",
  };
}

// A row shows what it holds: a picture of the file, the type of an artifact, or who writes.
function patchThreadLead(entry, thread, filter) {
  const view = thread.artifact_view;
  const kind = view?.viewer || thread.artifact_kind;
  const sender = senderOf(thread);
  const tag = view?.poster_url ? "poster" : kind && (filter === "artifacts" || !sender) ? "kind" : "sender";
  const sig = [tag, tag === "poster" ? view.poster_url : tag === "kind" ? kind : sender].join(":");
  if (sig === entry.leadSig) return;
  entry.leadSig = sig;
  entry.lead.className = `thread-lead is-${tag}`;
  if (tag === "poster") {
    const picture = el("img");
    Object.assign(picture, { src: view.poster_url, alt: "", loading: "lazy", decoding: "async" });
    picture.addEventListener("error", () => { entry.lead.className = "thread-lead is-kind"; entry.lead.replaceChildren(icon(...(KIND_ICONS[kind] || KIND_ICONS.download))); }, { once: true });
    entry.lead.replaceChildren(picture);
  } else if (tag === "kind") entry.lead.replaceChildren(icon(...(KIND_ICONS[kind] || KIND_ICONS.download)));
  else entry.lead.replaceChildren(createAvatarNode(sender || "agent", "agent", 32));
}

function patchThreadRowEntry(entry, thread, { filter, isSelected, isChecked, isSelecting }) {
  patchThreadLead(entry, thread, filter);
  entry.li.classList.toggle("is-selected", isSelected);
  entry.li.classList.toggle("is-checked", isChecked);

  if (isSelecting) {
    if (!entry.checkBtn) {
      entry.checkBtn = createRowCheckBtn(thread.id, thread.title || "");
      entry.topWrap.prepend(entry.checkBtn);
    }
    entry.mainBtn.setAttribute('aria-pressed', String(isChecked));
    entry.checkBtn.setAttribute("aria-checked", isChecked ? "true" : "false");
    entry.checkBtn.setAttribute("aria-label", `Select ${thread.title || ""}`);
  } else if (entry.checkBtn) {
    entry.mainBtn.removeAttribute('aria-pressed');
    entry.checkBtn.remove();
    entry.checkBtn = null;
  }

  const nextTitle = thread.title || "";
  setText(entry.titleEl, nextTitle);

  const showUnread = hasUnreadMail(thread) && filter !== 'trash' && !pendingArtifactRead(thread, state.artifactReads);
  if (entry.unreadDot.hidden === showUnread) entry.unreadDot.hidden = !showUnread;

  const nextAge = formatAge(filter === "trash" ? thread.trashed_at : thread.updated_at);
  setText(entry.ageEl, nextAge);

  // Compute compact metadata signature so unchanged metadata causes zero DOM mutations
  const metaItems = [];
  if (filter === "trash") {
    metaItems.push(["meta-status meta-status-danger", formatPurgeCountdown(thread.purge_at)]);
  } else {
    const agent = senderOf(thread);
    metaItems.push(["meta-status meta-status-agent", agent || "You"]);

    const delivery = formatDeliveryStatus(deliveryFor(thread));
    if (filter !== "inbox" && delivery) metaItems.push(["meta-text", delivery.label]);
    else if (!isRequest(thread) && !(thread.summary || thread.last_message_preview)) {
      const count = thread.message_count ?? thread.messages?.length ?? 0;
      if (count) metaItems.push(["meta-text", count + (count === 1 ? " post" : " posts")]);
    }
  }
  const nextMetaSig = metaItems.map(([c, t]) => `${c}:${t}`).join("|");
  if (nextMetaSig !== entry.metaSig) {
    entry.metaSig = nextMetaSig;
    entry.metaEl.hidden = metaItems.length === 0;
    // Patch existing spans in place before adding/removing to minimize churn
    const existing = entry.metaEl.children;
    for (let i = 0; i < metaItems.length; i += 1) {
      const [cls, txt] = metaItems[i];
      if (i < existing.length) {
        if (existing[i].className !== cls) existing[i].className = cls;
        setText(existing[i], txt);
      } else {
        entry.metaEl.append(el("span", cls, txt));
      }
    }
    while (entry.metaEl.children.length > metaItems.length) {
      entry.metaEl.lastElementChild.remove();
    }
  }

  // One fact beside the sender: the state of a delivery, or how the last message starts.
  const previewText = metaItems.length > 1 || isRequest(thread) ? "" : stripMarkdownPreview(thread.summary || thread.last_message_preview);
  if (previewText) {
    if (entry.summaryEl.hidden) entry.summaryEl.hidden = false;
    setText(entry.summaryEl, previewText);
  } else if (!entry.summaryEl.hidden) {
    entry.summaryEl.hidden = true;
    setText(entry.summaryEl, "");
  }

  // Trash row controls
  const nextTrashSig = filter === 'trash' && !unresolvedLink() ? (pendingPurgeId === thread.id ? 'confirm' : 'idle') : '';
  if (nextTrashSig !== entry.trashSig) {
    entry.trashSig = nextTrashSig;
    if (!nextTrashSig) {
      if (entry.trashControls) {
        entry.trashControls.remove();
        entry.trashControls = null;
      }
    } else {
      const trashControls = el("div", "trash-row-controls");
      const restoreBtn = el("button", "btn btn-secondary trash-restore-btn", "Restore");
      restoreBtn.type = "button";
      restoreBtn.addEventListener("click", (e) => {
        e.stopPropagation();
        void runRestoreThreads([thread.id]);
      });
      trashControls.append(restoreBtn);

      if (nextTrashSig === "confirm") {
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
      if (entry.trashControls) entry.trashControls.replaceWith(trashControls);
      else entry.li.append(trashControls);
      entry.trashControls = trashControls;
    }
  }
}

// The reader sent a row away. The next render moves the rows below it into the gap.
let closeRowGap = false;

function mailInsertAnchors(list, nextIds) {
  // Navigation restores its own position. At the top, show new arrivals.
  if (pendingScrollRestore || !threadRowMap.size || !list.some(t => !threadRowMap.has(t.id))) return [];
  if (dom.listContent.scrollTop <= 0) return [];

  const pane = dom.listContent.getBoundingClientRect();
  const anchors = [];
  for (const li of threadListUl.children) {
    const id = li.dataset.threadId;
    if (!nextIds.has(id)) continue;
    // Measure the content, not the section heading that may move to a new row.
    const row = threadRowMap.get(id).topWrap;
    const { top, bottom } = row.getBoundingClientRect();
    if (top >= pane.bottom) break;
    if (bottom > pane.top) anchors.push({ row, top });
  }
  return anchors;
}

function renderThreadList(filter) {
  const list = visibleThreads(state);
  renderBulkBar(filter);

  if (!threadListUl) {
    threadListUl = el("ul", "thread-list");
    threadListUl.setAttribute("role", "list");
    // A new width of the pane gives the rows new heights.
    if (typeof ResizeObserver === "function") new ResizeObserver(() => { rowsMoved = true; }).observe(threadListUl);
  }
  if (!threadListEmptyEl) {
    threadListEmptyEl = el("div", "empty-state");
    threadListEmptyEl.append(el("p", null, ""));
  }

  if (list.length === 0) {
    const msg = EMPTY_FILTER_MESSAGES[filter] || "No threads here.";
    if (threadListEmptyEl.firstChild.textContent !== msg) {
      threadListEmptyEl.firstChild.textContent = msg;
    }
    threadListUl.hidden = true;
    threadListEmptyEl.hidden = false;
    if (threadListEmptyEl.parentNode !== dom.listContent) {
      dom.listContent.append(threadListEmptyEl);
    }
    // Remove stale rows cleanly when switching to an empty filter
    clearThreadRows();
    return;
  }

  threadListEmptyEl.hidden = true;
  threadListUl.hidden = false;
  if (threadListUl.parentNode !== dom.listContent) {
    dom.listContent.append(threadListUl);
  }

  const active = activeThreadOf(state);
  const checkedSet = new Set(state.selectedIds);
  const isSelecting = filter !== "trash" && isBulkSelecting(state);
  threadListUl.classList.toggle("is-selecting", isSelecting);

  const requests = filter === "inbox" ? list.filter(isRequest).length : 0;
  const nextIds = new Set(list.map((t) => t.id));
  const anchors = mailInsertAnchors(list, nextIds);
  const settleRows = closeRowGap ? trackRows([...threadListUl.children], dom.listContent) : null;
  for (const [id, entry] of threadRowMap) {
    if (!nextIds.has(id)) {
      entry.li.remove();
      threadRowMap.delete(id);
      rowsMoved = true;
    }
  }

  list.forEach((thread, idx) => {
    const isSelected = isWideViewport() && active?.id === thread.id;
    const isChecked = checkedSet.has(thread.id);
    let entry = threadRowMap.get(thread.id);
    if (!entry) {
      entry = buildThreadRowEntry(thread.id);
      threadRowMap.set(thread.id, entry);
    }
    const group = filter !== "inbox" ? null : idx === 0 && requests
      ? ["Needs you", requests] : idx === requests ? ["Messages", list.length - requests] : null;
    if (group && entry.heading.dataset.section !== group.join(":")) {
      entry.heading.dataset.section = group.join(":");
      entry.heading.replaceChildren(el("span", null, group[0]), el("span", "section-count", String(group[1])));
    }
    setHidden(entry.heading, !group);
    entry.li.classList.toggle("request-row", isRequest(thread));
    setAttr(entry.mainBtn, "aria-current", isSelected ? "true" : "false");
    patchThreadRowEntry(entry, thread, { filter, isSelected, isChecked, isSelecting });

    // Reorder only when position actually differs (0 DOM ops when order is unchanged!)
    const currentAtIdx = threadListUl.children[idx];
    if (currentAtIdx !== entry.li) {
      threadListUl.insertBefore(entry.li, currentAtIdx || null);
      rowsMoved = true;
    }
  });

  if (anchors.length) {
    // A reply can move one visible thread to the front. Follow the median shift instead.
    const shifts = anchors.map(({ row, top }) => row.getBoundingClientRect().top - top);
    shifts.sort((a, b) => a - b);
    const delta = shifts[Math.floor(shifts.length / 2)];
    if (delta) dom.listContent.scrollTop += delta;
  }
  settleRows?.();
}

async function submitDecision(thread, artifact, payload) {
  if (formSubmitsInFlight.has(thread.id)) return;
  const id = artifact.id;
  const inFlight = formSubmitsInFlight;
  const signedIn = api.trackSession();
  inFlight.add(thread.id);
  try {
    const result = await api.submitArtifactAnswers(id, payload);
    const latest = state.threads.find(t => t.id === thread.id);
    // The next reader can have a draft of their own in this form.
    if (!latest || latest.artifact_id !== id || !signedIn()) return;
    if (result.conflict) {
      const conflict = { server_rev: result.server_rev };
      dispatch({ type: "THREAD_UPSERT", thread: { ...latest, artifact: { ...artifact, conflict } } });
      return;
    }
    dropDrafts(id);
    const now = Date.now();
    const saved = {
      ...artifact,
      server_rev: result.server_rev,
      submittedAt: result.answer?.created_at ?? Math.floor(now / 1000),
      answers: { ...(result.answer?.answers ?? payload.answers) },
      feedback: result.answer?.feedback ?? '',
      unanswered: result.answer?.unanswered ?? [],
      editing: false, reloaded: false, conflict: null,
    };
    const here = activeThreadOf(state)?.id === thread.id && (isWideViewport() || state.view.tag === "Thread");
    if (here) dispatch({ type: "AFTER_SEND_HOLD", threadId: thread.id, submittedAt: now });
    dispatch({ type: "THREAD_UPSERT", thread: {
      ...latest, ...result.thread, artifact: saved,
      delivery: result.delivery ?? result.thread?.delivery ?? { stage: "sent", artifact_id: id },
    } });
    if (here) {
      dom.detailPane.scrollTop = 0;
      const receipt = dom.mainContent.querySelector(".answer-receipt");
      receipt?.focus({ preventScroll: true });
      void animateEnter(receipt, { variant: "fade-up", durationMs: 120 });
    }
  } catch (err) {
    // The answers stay in the form. After a refused session they wait for the next sign-in.
    noticeFailure(err, "Could not send your answer. Try again.");
  } finally {
    inFlight.delete(thread.id);
    if (inFlight === formSubmitsInFlight && !inFlight.size) {
      const held = liveRefresh.submitsEnded();
      void refreshThreads();
      if (held) refreshOpenContent();
    }
  }
}

function requestAuthor(thread, art) {
  const agents = thread.participants?.filter(p => p.via === "agent") ?? [];
  const author = agents.find(p => p.handle === art.author);
  return author?.handle ?? (art.via === "agent" && agents.length === 1 ? agents[0].handle : null);
}

function renderDecision(thread, art) {
  const action = receiptAction(thread.id);

  const update = artifact => {
    const latest = state.threads.find(t => t.id === thread.id);
    if (!latest || latest.artifact_id !== art.id || supersededLoad(thread, latest)) return;
    dispatch({ type: "THREAD_UPSERT", thread: { ...latest, artifact } });
  };
  return renderFormArtifact(art, {
    delivery: deliveryFor(thread), status: workStatus(thread),
    requester: requestAuthor(thread, art),
    previousRequest: Boolean(art.submittedAt && thread.record?.approval?.pending),
    onNext: () => receiptAction(thread.id).run(), nextLabel: action.label,

    onEdit: () => update({ ...art, editing: true }),
    onCancel: () => {
      dropDrafts(art.id);
      update({ ...art, editing: false });
      dom.mainContent.querySelector('.form-edit')?.focus();
    },
    onSubmit: payload => commandHold.run(() => submitDecision(thread, art, payload)),
    onReload: async () => {
      try {
        const fresh = await loadNormalizedArtifact(art.id);
        if (!fresh) throw new Error("The request is unavailable. Open the inbox and try again.");
        update({ ...fresh, reloaded: true });
      } catch (err) {
        noticeFailure(err, "Could not load the request again.");
      }
    },
  });
}

const VIEWER_LABELS = Object.freeze({
  page: "Page",
  model: "3D model",
  video: "Video",
  audio: "Audio",
  image: "Picture",
  pdf: "PDF",
  text: "Text",
  markdown: "Document",
  table: "Table",
  folder: "Folder",
  download: "File",
});
const ARTIFACT_KIND_LABELS = Object.freeze({
  markdown: "Document",
  html: "HTML",
  files: "Files",
  form: "Form",
  diff: "Diff",
  gallery: "Gallery",
  dashboard: "Dashboard",
  card: "Card",
  motion: "Motion",
});

// One stage is mounted at a time. A repaint of the same revision keeps it, so a video or a page does
// not start again when a message arrives.
let activeStage = null;

function stageFor(art) {
  if (activeStage?.id === art.id) {
    activeStage.stage.offer(art);
    return activeStage.stage;
  }
  dropStage();
  const stage = createStage(art, {
    fresh: async rev => (await loadNormalizedArtifact(art.id, rev))?.view,
    onKey: ({ key: name, meta }) => { if (meta && name.toLowerCase() === "k") dispatch({ type: "PALETTE_OPEN" }); },
  });
  stage.node.addEventListener("stage-left", () => document.querySelector(".stage-full-btn")?.focus({ preventScroll: true }));
  stage.node.addEventListener("stage-revision", ({ detail }) => {
    const facts = stage.node.closest(".standalone-artifact-detail")?.querySelector(".meta-text");
    if (facts) setText(facts, standaloneFacts(detail));
  });
  activeStage = { id: art.id, stage };
  return stage;
}

function dropStage() {
  if (!activeStage) return;
  activeStage.stage.dispose();
  activeStage = null;
  // A revision that still loads was for the stage that closed.
  revisionChoice += 1;
}

function dropHiddenStage() {
  if (activeStage && (!activeStage.stage.node.isConnected || dom.detailPane.hidden)) dropStage();
}

// A thread always holds the latest revision, so each refresh can replace it. The older revision that
// the reader chose stays here until the reader leaves the thread.
let olderRevision = null;

function shownArtifact(thread) {
  const latest = thread?.artifact;
  if (!latest || olderRevision?.threadId !== thread.id || olderRevision.artifact.id !== latest.id) return latest;
  return { ...olderRevision.artifact, current_rev: latest.current_rev };
}

const isStageThread = thread => ["html", "files"].includes(shownArtifact(thread)?.kind ?? thread.artifact_kind);

function iconButton(label, art, run, cls = "") {
  const button = el("button", `btn btn-quiet icon-btn ${cls}`.trim());
  button.type = "button";
  button.title = label;
  button.append(icon(...art), el("span", "sr-only", label));
  button.addEventListener("click", () => run(button));
  return button;
}

async function copyText(text, done, otherWay = "Copy the address from the address bar.") {
  try {
    await navigator.clipboard.writeText(text);
    dispatch({ type: "NOTICE_INFO", text: done });
  } catch {
    dispatch({ type: "NOTICE_ERROR", text: `The browser did not allow the copy. ${otherWay}` });
  }
}

const MENU_ICONS = {
  link: ["M8.4 11.6a3 3 0 0 0 4.3 0l2.6-2.6a3 3 0 0 0-4.3-4.3l-1 1", "M11.6 8.4a3 3 0 0 0-4.3 0L4.7 11A3 3 0 0 0 9 15.3l1-1"],
  more: ["M4.6 9.4a.6.6 0 1 0 0 1.2.6.6 0 0 0 0-1.2", "M10 9.4a.6.6 0 1 0 0 1.2.6.6 0 0 0 0-1.2", "M15.4 9.4a.6.6 0 1 0 0 1.2.6.6 0 0 0 0-1.2"],
  history: ["M3.6 8A6.8 6.8 0 1 1 3.2 10.6", "M3.4 4.2V8h3.8", "M10 6.4V10l2.4 1.6"],
  bubble: ["M4 4h12v9.5H9.5L6 16.5v-3H4z"],
};

function revisionMenuGroup(art) {
  const latest = art?.current_rev ?? 1;
  if (!Number.isSafeInteger(latest) || latest < 2) return [];
  const activeRev = activeStage?.id === art.id ? activeStage.stage.rev : (art.artifact_rev ?? art.rev ?? latest);
  const revisions = Array.from({ length: latest }, (_, at) => latest - at);
  return [revisions.map(rev => ({
    label: rev === latest ? `Revision ${rev}, latest` : `Revision ${rev}`,
    checked: rev === activeRev,
    icon: icon(...MENU_ICONS.history),
    run: () => void openRevision(art, rev),
  }))];
}

/** The file part of the "More" menu: open it alone, save it, or go to an older revision. */
function stageMenuGroups(art) {
  if (!activeStage) return [];
  const links = activeStage.stage.links();
  const files = [];
  if (links.open) files.push({ label: "Open in a new tab", icon: icon(...STAGE_ICONS.tab), href: links.open, newTab: true });
  if (links.download) files.push({ label: links.count > 1 ? `Download ${links.count} files` : "Download", note: links.size, icon: icon(...ICONS.save), href: links.download, download: "" });
  const { stage } = activeStage;
  const { source } = stage;
  if (source !== undefined) files.push({ label: source ? "Show document" : "Show source", icon: icon(...ICONS.text), run: () => { stage.source = !source; } });
  return [files, ...revisionMenuGroup(art)];
}

let revisionChoice = 0;

async function openRevision(art, rev) {
  const choice = ++revisionChoice;
  const signedIn = api.trackSession();
  const expectedStage = activeStage;
  const expectedViewTag = state.view.tag;
  const expectedThreadId = expectedViewTag === "Artifact" ? null : activeThreadOf(state)?.id;
  try {
    const next = await loadNormalizedArtifact(art.id, rev);
    if (!signedIn() || choice !== revisionChoice) return;
    if (expectedStage && activeStage !== expectedStage) return;
    if (expectedViewTag === "Artifact") {
      if (state.view.tag !== "Artifact" || state.view.id !== art.id) return;
    } else if (activeThreadOf(state)?.id !== expectedThreadId) {
      return;
    }
    if (!next) throw new Error("This revision is not available.");
    if (isStageArtifact(next)) {
      if (activeStage?.id === art.id) activeStage.stage.take(next);
    } else {
      dropStage();
    }
    if (state.view.tag === "Artifact") return dispatch({ type: "ARTIFACT_LOADED", id: art.id, artifact: next });
    const threadId = activeThreadOf(state)?.id;
    olderRevision = rev < (art.current_rev ?? rev) ? { threadId, artifact: next } : null;
    render();
  } catch (error) {
    if (signedIn() && choice === revisionChoice) noticeFailure(error, "This revision is not available.");
  }
}

function peopleNode(participants) {
  const box = el("div", "menu-people");
  for (const person of participants) {
    const row = el("button", "menu-person");
    row.type = "button";
    row.setAttribute("role", "menuitem");
    row.append(createAvatarNode(person.handle, person.via, 24), el("span", "menu-label", person.handle), el("span", "menu-note", person.via === "human" ? "Owner" : "Agent"));
    box.append(tagProfileTrigger(row, person.handle, person.via));
  }
  return box;
}

function openThreadMenu(anchor, threadId) {
  const thread = [...state.threads, ...state.trashedThreads].find(t => t.id === threadId);
  if (!thread) return;
  const act = [{ label: "Copy link", icon: icon(...MENU_ICONS.link), run: () => void copyText(`${window.location.origin}/#/thread/${thread.id}`, "Link copied.") }];
  const shown = shownArtifact(thread);
  const groups = isStageThread(thread) && shown
    ? stageMenuGroups(shown)
    : (olderRevision?.threadId === thread.id && shown ? revisionMenuGroup(shown) : []);
  const narrow = state.viewport === "phone" && isStageThread(thread) && thread.trashed_at == null;
  const move = narrow ? [
    { label: "Snooze", icon: icon(...MAIL_FILTER_ICONS.snoozed), run: () => void runThreadCommand(thread.id, "snooze") },
    { label: "Move to Trash", danger: true, icon: icon(...MAIL_FILTER_ICONS.trash), run: () => void runTrashThreads([thread.id]) },
  ] : [];
  const people = participantsOfThread(thread);
  openMenu(anchor, [...groups, act, move, ...(people.length ? [peopleNode(people)] : [])], { label: "Thread" });
}

function renderArtifactNode(art, { artifactId, shownTitle, onUpdateArtifact, renderForm }) {
  if (!art) return null;
  const id = artifactId || art.id;
  const artifactRev = art.artifact_rev ?? art.rev;

  if (art.kind === "markdown") {
    return renderMarkdownArtifact(art, {
      shownTitle,
      onAddComment: (anchor, body, anchorKind = "selection") => runPageCommand(() => api.addArtifactComment(id, anchorKind, anchor, body), (added, notify) => {
        if (!added) return false;
        const normalized = {
          ...added,
          anchor: added.anchor ?? added.anchor_target ?? anchor,
        };
        onUpdateArtifact((latestArt) => ({
          ...latestArt,
          comments: [...(latestArt.comments || []), normalized],
        }));
        notify({ type: "NOTICE_CLEAR" });
        return true;
      }, "Failed to post comment."),
    });
  }

  if (isStageArtifact(art)) return stageFor(art).node;

  if (art.kind === "form") {
    return renderForm(art);
  }

  if (art.kind === "diff") {
    return renderDiffArtifact(art, {
      onHunkDecision: (hunkId, decision, rev = artifactRev) => runPageCommand(() => api.reviewHunk(id, hunkId, decision, rev), (res, notify) => {
        const persistedState = res?.state ?? hunkStateFromAction(decision);
        if (rev === artifactRev) {
          onUpdateArtifact((latestArt) => ({
            ...latestArt,
            decisions: { ...(latestArt.decisions || {}), [hunkId]: persistedState },
          }));
        }
        notify({ type: "NOTICE_CLEAR" });
        return persistedState;
      }, "Hunk review failed."),
    });
  }

  if (art.kind === "gallery") {
    return renderGalleryArtifact(art, {
      onGalleryDecide: (itemId, action) => runPageCommand(() => api.decideGalleryItem(id, itemId, action, artifactRev), (res, notify) => {
        const decision =
          res?.decision || (action === "pick" ? "picked" : action === "remove" ? "removed" : "unreviewed");
        onUpdateArtifact((latestArt) => ({
          ...latestArt,
          items: (latestArt.items || []).map((it) => {
            if (it.id !== itemId) return it;
            if (decision === "picked") return { ...it, picked: true, removed: false, decision };
            if (decision === "removed") return { ...it, picked: false, removed: true, decision };
            return { ...it, picked: false, removed: false, decision };
          }),
        }));
        notify({ type: "NOTICE_CLEAR" });
        return true;
      }, "Gallery decision failed."),
    });
  }

  if (art.kind === "dashboard") {
    return renderDashboardArtifact(art);
  }

  if (art.kind === "card") {
    return renderCardArtifact(art);
  }

  if (art.kind === "motion") {
    return renderMotionArtifact(art);
  }

  const fallback = el("section", "artifact artifact-fallback");
  fallback.append(el("pre", "artifact-fallback-json", JSON.stringify(art, null, 2)));
  return fallback;
}

function renderArtifactForThread(thread) {
  const art = shownArtifact(thread);
  if (!art) return null;

  return renderArtifactNode(art, {
    artifactId: thread.artifact_id || art.id,
    shownTitle: thread.title,
    onUpdateArtifact: (updater) => {
      const latest = state.threads.find((t) => t.id === thread.id) || thread;
      const latestArt = latest.artifact || art;
      dispatch({
        type: "THREAD_UPSERT",
        thread: {
          ...latest,
          artifact: updater(latestArt),
        },
      });
    },
    renderForm: (formArt) => renderDecision(thread, formArt),
  });
}

// When the answer of the hub is lost, a person sends the form again. The conflict is then with their own
// saved answer, so the page shows that receipt.
async function savedAnswer(artifact, payload) {
  // An update of the page waits for this answer too.
  const fresh = await untilAborted(loadNormalizedArtifact(artifact.id), AbortSignal.timeout(COMMAND_TIMEOUT_MS)).catch((err) => {
    console.warn("Could not compare with the saved answer; showing the conflict.", err?.status || err?.name);
    return null;
  });
  if (!fresh?.submittedAt || fresh.artifact_rev !== artifact.artifact_rev) return null;
  const same = (field) => JSON.stringify(fresh.answers[field.id] ?? null) === JSON.stringify(payload.answers[field.id] ?? null);
  return artifact.fields.every(same) && fresh.feedback.trim() === (payload.feedback ?? "").trim() ? fresh : null;
}

async function submitStandaloneDecision(artifact, payload) {
  const id = artifact.id;
  const inFlight = standaloneFormSubmitsInFlight;
  if (inFlight.has(id)) return;
  const signedIn = api.trackSession();
  inFlight.add(id);
  try {
    const result = await api.submitArtifactAnswers(id, payload);
    const left = () => state.view.tag !== "Artifact" || state.view.id !== id || !signedIn();
    if (left()) return;
    if (result.conflict) {
      const saved = await savedAnswer(artifact, payload);
      if (left()) return;
      if (saved) dropDrafts(id);
      dispatch({
        type: "ARTIFACT_LOADED",
        id,
        artifact: saved ?? { ...artifact, conflict: { server_rev: result.server_rev } },
      });
      return;
    }
    dropDrafts(id);
    const saved = {
      ...artifact,
      server_rev: result.server_rev,
      submittedAt: result.answer?.created_at ?? Math.floor(Date.now() / 1000),
      answers: { ...(result.answer?.answers ?? payload.answers) },
      feedback: result.answer?.feedback ?? "",
      unanswered: result.answer?.unanswered ?? [],
      editing: false,
      reloaded: false,
      conflict: null,
    };
    dispatch({ type: "ARTIFACT_LOADED", id, artifact: saved });
  } catch (err) {
    noticeFailure(err, "Could not send your answer. Try again.");
  } finally {
    inFlight.delete(id);
  }
}

function renderStandaloneForm(art) {
  const update = (nextArt) => {
    if (state.view.tag !== "Artifact" || state.view.id !== art.id) return;
    dispatch({ type: "ARTIFACT_LOADED", id: art.id, artifact: nextArt });
  };
  return renderFormArtifact(art, {
    requester: art.via === "agent" ? art.author : null,
    nextLabel: "Back to inbox",
    onNext: () => dispatch({ type: "NAVIGATE_MAIL", filter: "inbox" }),
    onEdit: () => update({ ...art, editing: true }),
    onCancel: () => {
      dropDrafts(art.id);
      update({ ...art, editing: false });
    },
    onSubmit: (payload) => commandHold.run(() => submitStandaloneDecision(art, payload)),
    onReload: async () => {
      try {
        const fresh = await loadNormalizedArtifact(art.id);
        if (!fresh) throw new Error("This artifact is unavailable. Open the inbox and try again.");
        update({ ...fresh, reloaded: true });
      } catch (err) {
        noticeFailure(err, "Failed to reload artifact.");
      }
    },
  });
}

function makeStandaloneBackButton() {
  const btn = el("button", "btn btn-quiet standalone-back-btn");
  btn.type = "button";
  const place = nameOfBack();
  btn.append(lineIcon("M15 6l-6 6 6 6"), el("span", null, place === 'Back' ? place : `Back to ${place.toLowerCase()}`));
  btn.addEventListener("click", goBack);
  return btn;
}

function standaloneFacts(art) {
  const rev = art.artifact_rev ?? art.rev ?? 1;
  const kind = VIEWER_LABELS[art.view?.viewer] || ARTIFACT_KIND_LABELS[art.kind] || String(art.kind || "Artifact");
  return [kind, rev > 1 ? `Revision ${rev}` : "", formatAge(art.updated_at || art.created_at)].filter(Boolean).join(" · ");
}

function standaloneArtifactSigOf(view) {
  if (view.phase !== "Ready" || !view.artifact) {
    return `artifact:${view.id}:${view.phase}:${view.error || ""}`;
  }
  const art = view.artifact;
  const commentsLen = Array.isArray(art.comments) ? art.comments.length : 0;
  const revsLen = Array.isArray(art.revisions) ? art.revisions.length : 0;
  const decisionsSig = art.decisions ? JSON.stringify(art.decisions) : "";
  const gallerySig =
    art.kind === "gallery" && Array.isArray(art.items)
      ? art.items.map((it) => `${it.id}:${it.picked ? 1 : 0}:${it.removed ? 1 : 0}`).join(",")
      : "";
  return [
    "artifact",
    view.id,
    view.phase,
    artifactMetaSigOf(art),
    commentsLen,
    revsLen,
    decisionsSig,
    gallerySig,
  ].join("|");
}

function renderStandaloneArtifactView() {
  dom.workspacePane.classList.remove("is-split", "is-calm");
  dom.listPane.hidden = true;
  dom.detailPane.hidden = false;
  dom.calmMount.hidden = true;
  if (dom.calmMount.childNodes.length > 0) dom.calmMount.replaceChildren();
  dom.mainContent.hidden = false;
  mountedDetail = null;

  const view = state.view;
  const nextSig = standaloneArtifactSigOf(view);
  if (lastDetailSig === nextSig && dom.mainContent.querySelector(".standalone-artifact-detail")) {
    return;
  }
  lastDetailSig = nextSig;

  // The stage stays where it is: a frame that moves in the page loads again.
  const facts = dom.mainContent.querySelector(".standalone-artifact-detail.is-stage .meta-text");
  if (facts && view.phase === "Ready" && activeStage?.id === view.artifact?.id) {
    if (activeStage.stage.rev === view.artifact.artifact_rev) setText(facts, standaloneFacts(view.artifact));
    activeStage.stage.offer(view.artifact);
    return;
  }

  const wrap = el("div", "thread-detail standalone-artifact-detail");
  wrap.dataset.artifactId = view.id;

  const nav = el("div", "standalone-artifact-nav");
  nav.append(makeStandaloneBackButton());
  wrap.append(nav);

  if (view.phase === "Loading") {
    const status = el("div", "empty-state standalone-artifact-status");
    status.setAttribute("role", "status");
    status.append(el("p", "meta-text", "Loading artifact..."));
    wrap.append(status);
    dom.mainContent.replaceChildren(wrap);
    return;
  }

  if (view.phase === "Error" || !view.artifact) {
    const errBox = el("section", "empty-state standalone-artifact-error");
    errBox.setAttribute("role", "alert");
    errBox.append(
      el("h2", "thread-detail-title", "Artifact unavailable"),
      el("p", "meta-text", view.error || "This artifact could not be loaded."),
    );
    const backBtn = el("button", "btn btn-primary", "Back to inbox");
    backBtn.type = "button";
    backBtn.addEventListener("click", () => dispatch({ type: "NAVIGATE_MAIL", filter: "inbox" }));
    errBox.append(backBtn);
    wrap.append(errBox);
    dom.mainContent.replaceChildren(wrap);
    return;
  }

  const art = view.artifact;
  const isStage = isStageArtifact(art);
  wrap.classList.toggle("has-decision", art.kind === "form");
  wrap.classList.toggle("is-stage", isStage);

  const header = el("header", "forum-header");
  const byline = el("div", "thread-origin standalone-artifact-byline");
  const via = art.via === "human" ? "human" : "agent";
  const author = el("div", "sender-identity");
  if (art.author) author.append(createAvatarNode(art.author, via, 36));
  const senderText = el("div", "sender-text");
  const senderLine = el("div", "sender-line");
  if (art.author) senderLine.append(el("span", "origin-label", via === "human" ? "You" : art.author));
  senderLine.append(el("span", "meta-text", standaloneFacts(art)));

  const toolbar = el("div", "thread-toolbar");
  const title = el("h2", "thread-detail-title", art.title || art.slug || art.id);
  toolbar.append(title);
  senderText.append(...(isStage ? [toolbar] : []), senderLine);
  author.append(senderText);

  const actions = el("div", "thread-commands");
  if (validLinkId(art.thread_id)) {
    const thread = el("a", "btn btn-quiet icon-btn");
    thread.href = `#/thread/${art.thread_id}`;
    thread.title = "Open thread";
    thread.append(icon(...MENU_ICONS.bubble), el("span", "sr-only", "Open thread"));
    actions.append(thread);
  }
  if (isStage) actions.append(iconButton("Full screen", STAGE_ICONS.full, () => activeStage?.stage.enter(), "stage-full-btn"));
  const more = iconButton("More", MENU_ICONS.more, button => {
    const current = state.view.artifact ?? art;
    const groups = isStageArtifact(current)
      ? stageMenuGroups(current)
      : (current.current_rev >= 2 && (current.artifact_rev ?? current.rev) < current.current_rev ? revisionMenuGroup(current) : []);
    openMenu(button, [
      ...groups,
      [{ label: "Copy link", icon: icon(...MENU_ICONS.link), run: () => void copyText(`${window.location.origin}/#/artifact/${art.id}`, "Link copied.") }],
    ], { label: "Artifact" });
  }, "thread-more-btn");
  more.setAttribute("aria-haspopup", "menu");
  more.setAttribute("aria-expanded", "false");
  actions.append(more);
  byline.append(author, actions);
  header.append(byline, ...(isStage ? [] : [toolbar]));

  const surface = el("div", "request-surface");
  surface.append(header);

  const artifactSlot = el("div", "thread-artifact-slot");
  const artNode = renderArtifactNode(art, {
    artifactId: art.id,
    shownTitle: title.textContent,
    onUpdateArtifact: (updater) => {
      if (state.view.tag !== "Artifact" || state.view.id !== art.id || state.view.phase !== "Ready") return;
      dispatch({ type: "ARTIFACT_LOADED", id: art.id, artifact: updater(state.view.artifact) });
    },
    renderForm: (formArt) => renderStandaloneForm(formArt),
  });
  if (artNode) {
    artifactSlot.append(artNode);
  } else {
    artifactSlot.hidden = true;
  }
  surface.append(artifactSlot);
  wrap.append(surface);

  dom.mainContent.replaceChildren(wrap);
}

function buildAuditEventNodes(ev) {
  const actor = ev.actor_handle || ev.actor || "system";
  const isAgent = ev.via !== "human";
  const actorNode = tagProfileTrigger(
    el("span", isAgent ? "forum-author-agent" : "forum-author-inline", actor),
    actor,
    isAgent ? "agent" : "human",
  );
  let verb = `${ev.action || "updated thread"}`;
  try {
    const parsed = JSON.parse(ev.detail || "{}");
    switch (parsed?.cmd) {
      case "agent_claim":
        verb = "claimed this thread";
        break;
      case "agent_renew":
        verb = "renewed lease";
        break;
      case "agent_ask_human":
        verb = "requested human input";
        break;
      case "agent_handoff":
      case "human_handoff": {
        const tgt = parsed.next_target;
        const label = typeof tgt === "string" ? tgt : tgt?.agent || "any agent";
        verb = `handed off to ${label}`;
        break;
      }
      case "human_approve":
        verb = "approved";
        break;
      case "human_snooze":
        verb = "snoozed this thread";
        break;
      case "agent_settle":
      case "human_settle":
        verb = "marked this thread done";
        break;
      default:
        verb = "updated thread";
    }
  } catch (err) {
    if (!(err instanceof SyntaxError)) throw err;
    verb = "updated thread";
  }
  return [actorNode, document.createTextNode(` ${verb}`)];
}

// Persistent mounted thread detail controller (surgical in-place patching across SSE bursts)
let mountedDetail = null;

// The next render builds each editor again from the drafts. Agents and a standalone form have no mountedDetail.
function clearEditors() {
  if (!mountedDetail && !dom.mainContent.querySelector('.agent-forum-composer, .standalone-artifact-detail .postbox-form')) return;
  mountedDetail = null;
  dom.mainContent.replaceChildren();
}

// The record holds a full address (principal::name@machine). A reader needs the name.
const shortAgent = address => String(address).split("::").at(-1).split("@")[0];

function patchThreadPhaseStripInPlace(phaseStrip, thread, isTrashed, jumpHost = phaseStrip) {
  const phase = thread.record?.state?.phase || "inbox";
  const answered = thread.artifact?.kind === "form" && thread.artifact.submittedAt;
  const deliveryInfo = isTrashed || answered ? null : formatDeliveryStatus(deliveryFor(thread));

  // 1. Primary phase tag
  let tagCls = null;
  let tagText = null;
  const waitsOnOwner = thread.record?.approval?.pending && deliveryInfo?.stage !== "waiting_human";
  if (isTrashed) {
    tagCls = "phase-tag phase-tag-danger";
    tagText = formatPurgeCountdown(thread.purge_at);
  } else if (answered && !thread.record?.approval?.pending) {
    // A receipt has its own status. A legacy thread flag cannot prove consent.
  } else if (deliveryInfo && !waitsOnOwner) {
    // The delivery says where the thread is. A second state beside it repeats or contradicts it.
  } else if (waitsOnOwner) {
    tagCls = "phase-tag phase-tag-human";
    tagText = "Waiting on you";
  } else if (phase === "inbox" && mailFilterOfThread(thread) === 'inbox') {
    tagCls = "phase-tag phase-tag-human";
    tagText = "Inbox";
  } else if (phase === "working") {
    const ownerLabel = thread.owner_handle || thread.record?.state?.owner || "agent";
    tagCls = "phase-tag phase-tag-agent";
    tagText = `${shortAgent(ownerLabel)} is working`;
  } else if (phase === "waiting_agent") {
    const tgt = thread.record?.state?.target;
    const tgtLabel = typeof tgt === "string" ? tgt : tgt?.agent || "any";
    tagCls = "phase-tag phase-tag-agent";
    tagText = tgtLabel === "any" ? "Waiting for an agent" : `Waiting for ${shortAgent(tgtLabel)}`;
  } else if (phase === "snoozed") {
    tagCls = "phase-tag";
    tagText = "Snoozed";
  } else if (phase === "settled") {
    tagCls = "phase-tag phase-tag-ok";
    tagText = "Done";
  }

  let phaseTag = phaseStrip.querySelector(".phase-tag");
  if (tagText) {
    if (!phaseTag) {
      phaseTag = el("span", tagCls, tagText);
      phaseStrip.prepend(phaseTag);
    } else {
      if (phaseTag.className !== tagCls) phaseTag.className = tagCls;
      setText(phaseTag, tagText);
    }
  } else if (phaseTag) {
    phaseTag.remove();
  }

  // 2. Delivery pill
  let dPill = phaseStrip.querySelector(".delivery-pill");
  if (deliveryInfo) {
    const dCls = `delivery-pill delivery-pill-${deliveryInfo.tone}`;
    if (!dPill) {
      dPill = el("span", dCls, deliveryInfo.label);
      phaseStrip.append(dPill);
    } else {
      if (dPill.className !== dCls) dPill.className = dCls;
      setText(dPill, deliveryInfo.label);
    }
    dPill.dataset.deliveryStage = deliveryInfo.stage;
  } else if (dPill) {
    dPill.remove();
  }

  // 3. Jump link post count (patched text node in place -> 0 removed nodes on SSE reply!)
  const postCount = discussionMessages(thread).length;
  const firstReply = postCount === 0 && thread.artifact?.kind === 'form' && canReplyToThread(thread);
  // A stage keeps its discussion in a drawer, so the button is always there to open it.
  const stage = isStageThread(thread);
  const showJump = Boolean((thread.artifact && (postCount > 0 || firstReply)) || (stage && (postCount > 0 || canReplyToThread(thread))));
  let jumpLink = jumpHost.querySelector(".forum-jump-link");
  if (showJump) {
    const jumpText = firstReply ? 'Reply' : postCount ? String(postCount) : '';
    if (!jumpLink) {
      jumpLink = el("a", "btn btn-quiet forum-jump-link");
      jumpLink.append(icon(...MENU_ICONS.bubble), el('span', null, jumpText));
      jumpLink.addEventListener('click', event => {
        event.preventDefault();
        const wrap = mountedDetail?.wrap;
        if (!wrap) return;
        if (wrap.classList.contains('is-stage')) return toggleDiscussion();
        if (jumpLink.hash === '#reply-text') {
          wrap.querySelector('.forum-composer textarea')?.focus({preventScroll:true});
          wrap.querySelector('.forum-composer')?.scrollIntoView({block:'end'});
        } else {
          wrap.querySelector('.forum-stream')?.scrollIntoView({block:'start'});
        }
      });
      jumpHost.prepend(jumpLink);
    } else {
      setText(jumpLink.lastElementChild, jumpText);
    }
    if (stage) jumpLink.setAttribute('aria-expanded', String(jumpLink.closest('.thread-detail')?.dataset.discussion === 'open'));
    jumpLink.href = firstReply ? '#reply-text' : '#forum-stream';
    const label = firstReply ? 'Reply to thread' : postCount === 1 ? '1 post' : postCount ? postCount + ' posts' : 'Discussion';
    jumpLink.setAttribute('aria-label', label);
    jumpLink.title = label;
  } else if (jumpLink) {
    jumpLink.remove();
  }
}

// Beside a stage the discussion is a drawer: Closed | Open, kept in data-discussion.
function toggleDiscussion(open) {
  const wrap = mountedDetail?.isStage ? mountedDetail.wrap : null;
  if (!wrap) return;
  const next = open ?? wrap.dataset.discussion !== 'open';
  wrap.dataset.discussion = next ? 'open' : 'closed';
  const button = wrap.querySelector('.forum-jump-link');
  button?.setAttribute('aria-expanded', String(next));
  if (next) {
    button?.classList.remove('has-new');
    const stream = mountedDetail.stream;
    stream.scrollTop = stream.scrollHeight;
    markVisibleDiscussionRead();
  }
}

function buildThreadCommandsContent(cmdGroup, thread, isTrashed) {
  const btns = [];
  if (isTrashed) {
    const restoreBtn = el("button", "btn btn-primary", "Restore");
    restoreBtn.type = "button";
    restoreBtn.addEventListener("click", () => void runRestoreThreads([thread.id]));
    btns.push(restoreBtn);

    if (pendingPurgeId === thread.id) {
      const confirmBtn = el("button", "btn btn-danger", "Confirm delete");
      confirmBtn.type = "button";
      confirmBtn.addEventListener("click", () => void runPurgeThread(thread.id));
      const cancelBtn = el("button", "btn btn-quiet", "Cancel");
      cancelBtn.type = "button";
      cancelBtn.addEventListener("click", () => {
        pendingPurgeId = null;
        render();
      });
      btns.push(confirmBtn, cancelBtn);
    } else {
      const purgeBtn = el("button", "btn btn-secondary", "Delete permanently");
      purgeBtn.type = "button";
      purgeBtn.addEventListener("click", () => {
        pendingPurgeId = thread.id;
        render();
      });
      btns.push(purgeBtn);
    }
  } else {
    btns.push(
      iconButton("Snooze", MAIL_FILTER_ICONS.snoozed, () => void runThreadCommand(thread.id, "snooze"), "thread-snooze-btn"),
      iconButton("Trash", MAIL_FILTER_ICONS.trash, () => void runTrashThreads([thread.id]), "thread-trash-btn"),
    );
  }
  if (isStageThread(thread)) btns.unshift(iconButton("Full screen", STAGE_ICONS.full, () => activeStage?.stage.enter(), "stage-full-btn"));
  const more = iconButton("More", MENU_ICONS.more, button => openThreadMenu(button, thread.id), "thread-more-btn");
  more.setAttribute("aria-haspopup", "menu");
  more.setAttribute("aria-expanded", "false");
  btns.push(more);
  const jump = cmdGroup.querySelector(".forum-jump-link");
  cmdGroup.replaceChildren(...(jump ? [jump] : []), ...btns);
}

function participantsOfThread(thread) {
  if (Array.isArray(thread.participants) && thread.participants.length > 0) {
    return thread.participants;
  }
  const map = new Map();
  for (const m of thread.messages || []) {
    const h = m.author_handle || m.author || "unknown";
    if (!map.has(h)) map.set(h, m.via || "agent");
  }
  return [...map.entries()].map(([handle, via]) => ({ handle, via }));
}

function discussionMessages(thread) {
  const messages = thread.messages || [];
  const saved = thread.artifact?.submittedAt;
  if (!saved || thread.artifact.editing) return messages;
  // The current receipt already shows the latest answer. Preserve earlier edits and replies.
  const last = messages.findLastIndex(m => m.kind === "form_answer" && m.via === "human" && m.created_at === saved);
  if (last >= 0 && thread.id === postLink.target?.threadId && messages[last].id === postLink.target.messageId) return messages;
  return last < 0 ? messages : messages.filter((_, index) => index !== last);
}

function timelineItemsOfThread(thread) {
  const items = [];
  for (const m of discussionMessages(thread)) {
    items.push({
      key: `msg:${m.id || `${m.created_at}:${(m.body || "").slice(0, 24)}`}`,
      kind: "message",
      at: m.created_at || 0,
      data: m,
    });
  }
  for (const [idx, ev] of (thread.events || []).entries()) {
    if (isSuppressedAuditEvent(ev)) continue;
    items.push({
      key: `ev:${ev.id || `${ev.at || 0}:${ev.action || ""}:${idx}`}`,
      kind: "event",
      at: ev.at || 0,
      data: ev,
    });
  }
  return items.sort(byTime);
}

function messageFooterSig(m, isTrashed) {
  const rx = (m.reactions || []).map((r) => `${r.emoji}:${r.count}:${r.reacted_by_me ? 1 : 0}`).join(",");
  const rd = (m.read_by || []).map((r) => r.handle || r.principal_id).join(",");
  return `${isTrashed ? 1 : 0}|${rx}|${rd}`;
}

function renderMessagePostNode(m, { threadId, isTrashed, onToggleReaction }) {
  const isHuman = m.via === "human";
  const handle = m.author_handle || m.author || "unknown";
  const post = el("article", `forum-post ${isHuman ? "forum-post-human" : "forum-post-agent"}`);
  post.dataset.messageId = m.id;
  post.dataset.footerSig = messageFooterSig(m, isTrashed);

  const main = el("div", "forum-post-main");
  const head = el("div", "forum-post-head");
  const authorNode = buildPostAuthor(handle, m.via, isHuman ? "forum-author" : "forum-author forum-author-agent");
  const ageNode = el("span", "mono-meta", formatAge(m.created_at));
  head.append(authorNode, ageNode);

  const bodyNode = el("div", "forum-post-body");
  bodyNode.append(renderMarkdownFragment(m.body));

  const foot = el("div", "forum-post-foot");
  fillMessagePostFoot(foot, m, { threadId, isTrashed, onToggleReaction });

  main.append(head, bodyNode, foot);
  post.append(main);
  post._bodyText = m.body;
  post._ageNode = ageNode;
  post._footNode = foot;
  return post;
}

function fillMessagePostFoot(foot, m, { threadId, isTrashed, onToggleReaction }) {
  const children = [
    buildReactionBar({
      post: { threadId, messageId: m.id },
      reactions: m.reactions || [],
      readOnly: isTrashed,
      onToggleReaction: isTrashed ? null : (emoji) => onToggleReaction(m.id, emoji),
    }),
  ];
  const readers = (m.read_by || []).filter(r => r.handle !== (m.author_handle || m.author) || r.via !== m.via);
  if (readers.length > 0) {
    const readBox = el("div", "forum-read-receipts");
    const miniAvatars = el("span", "participant-avatars");
    const nameNodes = [document.createTextNode("Read by ")];
    readers.forEach((r, idx) => {
      const rHandle = r.handle || r.principal_id;
      if (idx < 4) {
        const mini = tagProfileTrigger(createAvatarNode(rHandle, r.via, 16), rHandle, r.via);
        miniAvatars.append(mini);
      }
      if (idx > 0) nameNodes.push(document.createTextNode(", "));
      nameNodes.push(
        tagProfileTrigger(
          el("span", r.via === "human" ? null : "forum-author-agent", rHandle),
          rHandle,
          r.via,
        ),
      );
    });
    const labelSpan = el("span", null);
    labelSpan.append(...nameNodes);
    readBox.append(miniAvatars, labelSpan);
    children.push(readBox);
  }
  foot.replaceChildren(...children);
}

function artifactDetailSigOf(thread) {
  const art = shownArtifact(thread);
  if (!art) return "none";
  const commentsLen = Array.isArray(art.comments) ? art.comments.length : 0;
  const decisionsSig = art.decisions ? JSON.stringify(art.decisions) : "";
  const gallerySig =
    art.kind === "gallery" && Array.isArray(art.items)
      ? art.items.map((it) => `${it.id}:${it.picked ? 1 : 0}:${it.removed ? 1 : 0}`).join(",")
      : "";
  const formAfterTag =
    art.kind === "form" && heldThreadId(state) === thread.id ? state.afterSend.tag : "Idle";
  return [
    artifactMetaSigOf(art),

    Boolean(art.submittedAt && thread.record?.approval?.pending),
    commentsLen,
    decisionsSig,
    gallerySig,
    formAfterTag,
  ].join("|");
}

function reconcileThreadStream(streamEl, emptyPlaceholder, itemMap, thread, isTrashed, onToggleReaction) {
  streamEl.dataset.loading = String((thread.messages?.length ?? 0) < (thread.message_count || 0) && itemMap.size === 0);
  const timelineItems = timelineItemsOfThread(thread);
  const missing = !demoMode && streamEl.dataset.loading === 'true' && timelineItems.length === 0;
  const failed = missing && messagesFailedFor.has(thread.id);
  const pending = missing && !failed;
  if (pending) streamEl.setAttribute('aria-busy', 'true'); else streamEl.removeAttribute('aria-busy');
  if (timelineItems.length === 0) {
    const words = pending ? 'Loading posts' : failed ? 'The posts did not load.' : 'No posts yet.';
    if (emptyPlaceholder.firstChild?.data !== words) {
      emptyPlaceholder.textContent = words;
      if (failed) {
        const again = el('button', 'btn btn-secondary', 'Try again');
        again.type = 'button';
        again.addEventListener('click', () => { messagesFailedFor.delete(thread.id); render(); void ensureThreadArtifact(thread.id); });
        emptyPlaceholder.append(again);
      }
    }
    emptyPlaceholder.classList.toggle('is-late', pending);
    emptyPlaceholder.classList.toggle('is-failed', failed);
    if (emptyPlaceholder.hidden) emptyPlaceholder.hidden = false;
    for (const [k, node] of itemMap) {
      node.remove();
      itemMap.delete(k);
    }
    return;
  }

  if (!emptyPlaceholder.hidden) emptyPlaceholder.hidden = true;
  const nextKeys = new Set(timelineItems.map((it) => it.key));
  for (const [k, node] of itemMap) {
    if (!nextKeys.has(k)) {
      node.remove();
      itemMap.delete(k);
    }
  }

  for (let i = 0; i < timelineItems.length; i += 1) {
    const item = timelineItems[i];
    let node = itemMap.get(item.key);
    if (!node) {
      if (item.kind === "event") {
        const divider = el("div", "forum-event-divider");
        const text = el("span", "forum-event-text");
        text.append(...buildAuditEventNodes(item.data), el("span", "mono-meta", formatAge(item.data.at)));
        divider.append(text);
        node = divider;
      } else {
        node = renderMessagePostNode(item.data, {
          threadId: thread.id,
          isTrashed,
          onToggleReaction,
        });
      }
      node.dataset.timelineKey = item.key;
      itemMap.set(item.key, node);
    } else if (item.kind === "message") {
      if (node._bodyText !== item.data.body) {
        node.querySelector('.forum-post-body').replaceChildren(renderMarkdownFragment(item.data.body));
        node._bodyText = item.data.body;
      }
      const nextAge = formatAge(item.data.created_at);
      if (node._ageNode) setText(node._ageNode, nextAge);
      const nextFootSig = messageFooterSig(item.data, isTrashed);
      if (node.dataset.footerSig !== nextFootSig) {
        node.dataset.footerSig = nextFootSig;
        fillMessagePostFoot(node._footNode, item.data, { threadId: thread.id, isTrashed, onToggleReaction });
      }
    }

    // Prepend new posts without detaching controls in existing posts.
    const currentAtIdx = streamEl.children[i];
    if (currentAtIdx !== node) {
      streamEl.insertBefore(node, currentAtIdx || null);
    }
  }
}

function patchMountedThreadDetail(thread) {
  const m = mountedDetail;
  if (!m || m.threadId !== thread.id) return false;
  const isTrashed = thread.trashed_at != null;
  if (m.isTrashed !== isTrashed || m.canReply !== canReplyToThread(thread) || m.isStage !== isStageThread(thread)) return false;
  syncViewerProfile(m.composerProfile, 32);
  m.wrap.classList.toggle("has-decision", thread.artifact_kind === "form" || thread.artifact?.kind === "form");

  if (m.sender.textContent !== threadOrigin(thread)) {
    setText(m.sender, threadOrigin(thread));
    m.wrap.querySelector(".sender-identity > .avatar")?.replaceWith(originAvatar(thread));
  }
  if (m.titleEl.textContent !== (thread.title || "")) {
    m.titleEl.textContent = thread.title || "";
  }

  const nextCmdSig = `${isTrashed ? 1 : 0}:${pendingPurgeId === thread.id ? 1 : 0}`;
  if (nextCmdSig !== m.cmdSig) {
    m.cmdSig = nextCmdSig;
    buildThreadCommandsContent(m.cmdGroup, thread, isTrashed);
  }

  const phase = thread.record?.state?.phase || "inbox";
  const nextPhaseSig = [
    isTrashed ? `trash:${thread.purge_at || 0}` : phase,
    Boolean(thread.artifact?.submittedAt),
    Boolean(thread.record?.approval?.pending),
    thread.owner_handle || thread.record?.state?.owner || "",
    typeof thread.record?.state?.target === "string"
      ? thread.record.state.target
      : thread.record?.state?.target?.agent || "",
    deliverySigOf(thread.delivery),
    thread.artifact || isStageThread(thread) ? (thread.messages || []).length : 0,
  ].join("|");
  if (nextPhaseSig !== m.phaseSig) {
    m.phaseSig = nextPhaseSig;
    patchThreadPhaseStripInPlace(m.phaseStrip, thread, isTrashed, m.cmdGroup);
  }

  // A new revision clears the artifact of the thread until its content arrives. Keep the old one on
  // screen for that time: an empty slot would end full screen and lose the reading position.
  const loadsRevision = !thread.artifact && Boolean(m.artifactId) && m.artifactId === thread.artifact_id;
  const nextArtSig = loadsRevision ? m.artifactSig : artifactDetailSigOf(thread);
  if (nextArtSig !== m.artifactSig) {
    m.artifactSig = nextArtSig;
    m.artifactId = thread.artifact?.id;
    const artNode = renderArtifactForThread(thread);
    m.artifactSlot.hidden = !artNode;
    // The stage is the same node for each revision. A frame that moves in the page loads again.
    if (!artNode || artNode.parentNode !== m.artifactSlot) m.artifactSlot.replaceChildren(...(artNode ? [artNode] : []));
  } else {
    syncThreadDeliveryDom(thread);
  }

  reconcileThreadStream(m.stream, m.emptyPlaceholder, m.streamItemMap, thread, isTrashed, m.onToggleReaction);
  return true;
}

const replyErrors = new Map(); // The notice of each reply that failed. It goes when the reply came.
async function postThreadReply(threadId, text) {
  const current = () => state.threads.find(t => t.id === threadId);
  if (!canReplyToThread(current())) throw new Error('Open the current request before you reply.');
  const submitted = forumDelivery?.route(threadId);
  const recipient = forumDelivery ? destination(submitted) : undefined;
  let msg;
  try {
    msg = await api.postMessage(threadId, text, 'comment', recipient);
  } catch (error) {
    if (!recipient || error.status !== 409) throw error;
    void refreshPeers();
    throw Object.assign(new Error('This listener is unavailable. Choose another listener or select Post only.'), { status: error.status });
  }
  if (recipient && msg.notify_peer !== recipient) {
    dispatch({type:'NOTICE_ERROR',text:'Message saved. The hub did not confirm the notification.'});
  } else {
    forumDelivery?.saved(dom.mainContent, threadId, submitted);
    if (recipient) void forumReceipts?.refresh(threadId);
  }
  const latest = current();
  if (!latest) return;
  // The live update can arrive before the HTTP response. Keep only one copy.
  const append = (items = []) => items.some(item => item.id === msg.id) ? items : [...items, msg];
  const messages = append(latest.messages);
  const thread = { ...latest, messages, message_count: Math.max(latest.message_count || 0, messages.length) };
  dispatch({ type: 'THREAD_UPSERT', thread });
  void refreshThreads();
}

const threadOrigin = thread => senderOf(thread) || "You";
const originAvatar = thread => {
  const agent = senderOf(thread);
  return createAvatarNode(agent || thread.participants?.[0]?.handle || "owner", agent ? "agent" : "human", 36);
};

function renderThreadDetailIntoMain(thread, { showBackButton }) {
  if (!thread) {
    mountedDetail = null;
    if (showBackButton) {
      const missing = el("div", "empty-state");
      const back = el("button", "btn btn-secondary", "Back to Mail");
      back.type = "button";
      back.addEventListener("click", goBack);
      missing.append(back);
      dom.mainContent.replaceChildren(missing);
    } else {
      dom.mainContent.replaceChildren();
    }
    return;
  }

  const wrap = el("div", "thread-detail");
  wrap.classList.toggle("has-decision", thread.artifact_kind === "form" || thread.artifact?.kind === "form");
  wrap.dataset.threadId = thread.id;
  const isTrashed = thread.trashed_at != null;

  // Forum Header
  const header = el("header", "forum-header");
  const toolbar = el("div", "thread-toolbar");
  const titleEl = el("h2", "thread-detail-title", thread.title);
  toolbar.append(titleEl);

  // A stage needs the height, so its title shares one row with the sender and the actions.
  const isStage = isStageThread(thread);
  wrap.classList.toggle("is-stage", isStage);
  if (isStage) wrap.dataset.discussion = "closed";
  const cmdGroup = el("div", "thread-commands");
  buildThreadCommandsContent(cmdGroup, thread, isTrashed);
  const byline = el("div", "thread-origin");
  const sender = el("span", "origin-label", threadOrigin(thread));
  const author = el("div", "sender-identity");
  const metaRow = el("div", "forum-header-meta");
  const phaseStrip = el("div", "forum-phase-strip");
  wrap.append(cmdGroup); // The strip reads the drawer state from its thread.
  patchThreadPhaseStripInPlace(phaseStrip, thread, isTrashed, cmdGroup);
  metaRow.append(phaseStrip);
  const senderText = el("div", "sender-text");
  const senderLine = el("div", "sender-line");
  senderLine.append(sender, metaRow);
  senderText.append(...(isStage ? [toolbar] : []), senderLine);
  author.append(originAvatar(thread), senderText);
  byline.append(author, cmdGroup);
  header.append(byline, ...(isStage ? [] : [toolbar]));
  const surface = el("div", "request-surface");
  surface.append(header);
  wrap.append(surface);

  // Artifact Slot
  const artifactSlot = el("div", "thread-artifact-slot");
  const artifactNode = renderArtifactForThread(thread);
  if (artifactNode) {
    artifactSlot.append(artifactNode);
  } else {
    artifactSlot.hidden = true;
  }
  surface.append(artifactSlot);

  // Keep the decision above an independently scrolling discussion.
  const stream = el("section", "forum-stream");
  stream.id = "forum-stream";
  stream.setAttribute("aria-label", "Discussion");

  const emptyPlaceholder = el("p", "meta-text", "No posts yet.");
  emptyPlaceholder.hidden = true;
  stream.append(emptyPlaceholder);

  const handleToggleReaction = (msgId, emoji) => toggleReaction(thread.id, msgId, emoji);

  const streamItemMap = new Map();
  reconcileThreadStream(stream, emptyPlaceholder, streamItemMap, thread, isTrashed, handleToggleReaction);
  // Keep emptyPlaceholder at the end so timeline items always occupy indices 0..N-1 cleanly
  if (emptyPlaceholder.parentNode === stream) {
    stream.append(emptyPlaceholder);
  }
  const discussion = el(isStage ? "aside" : "div", "thread-discussion");
  if (isStage) {
    discussion.setAttribute("aria-label", "Discussion");
    const head = el("div", "discussion-head");
    head.append(el("strong", null, "Discussion"), iconButton("Close discussion", STAGE_ICONS.close, () => toggleDiscussion(false)));
    discussion.append(head);
    if (hasUnreadMail(thread) && discussionMessages(thread).length) cmdGroup.querySelector(".forum-jump-link")?.classList.add("has-new");
  }
  discussion.append(stream);
  wrap.append(discussion);

  // While a form is open, feedback belongs to the answer, not the discussion.
  const canReply = canReplyToThread(thread);
  let composerProfile;
  if (canReply) {
    const composer = el("form", "forum-composer");
    composer.dataset.threadId = thread.id;
    composerProfile = el('button', 'btn btn-quiet icon-btn');
    composerProfile.type = 'button';
    syncViewerProfile(composerProfile, 32);
    composer.append(composerProfile);

    const box = el("div", "forum-composer-box");
    const replyInput = el("textarea", "text-area");
    replyInput.id = 'reply-text';
    replyInput.rows = 1;
    replyInput.placeholder = "Write a reply";
    replyInput.setAttribute("aria-label", "Reply to thread");

    const composerFoot = el("div", "forum-composer-foot");
    const keys = el("span", "reply-shortcut");
    keys.setAttribute("aria-label", "Command and Enter to send");
    keys.append(el("kbd", null, "⌘"), el("kbd", null, "Enter"));
    composerFoot.append(keys);
    const replyBtn = el("button", "btn btn-primary", "Reply");
    replyBtn.type = 'submit';
    composerFoot.append(replyBtn);

    box.append(replyInput, composerFoot);
    composer.append(box);
    bindReply(composer, replyInput, replyBtn, {
      threadId: thread.id,
      send: text => postThreadReply(thread.id, text),
      onError: err => { noticeFailure(err, 'Could not send the reply.'); replyErrors.set(thread.id, state.notice); },
      // The list of threads can show the reply in the middle of a dispatch.
      onSaved: () => queueMicrotask(() => {
        if (state.notice && state.notice === replyErrors.get(thread.id)) dispatch({ type: 'NOTICE_CLEAR' });
        replyErrors.delete(thread.id);
        uiVersion.flushPendingIfIdle();
      }),
    });
    discussion.append(composer);
  }

  const phase = thread.record?.state?.phase || "inbox";
  mountedDetail = {
    isStage,
    threadId: thread.id,
    canReply,
    composerProfile,
    isTrashed,
    wrap,
    sender,
    titleEl,
    cmdGroup,
    cmdSig: `${isTrashed ? 1 : 0}:${pendingPurgeId === thread.id ? 1 : 0}`,
    phaseStrip,
    phaseSig: [
      isTrashed ? `trash:${thread.purge_at || 0}` : phase,
      Boolean(thread.artifact?.submittedAt),
      Boolean(thread.record?.approval?.pending),
      thread.owner_handle || thread.record?.state?.owner || "",
      typeof thread.record?.state?.target === "string"
        ? thread.record.state.target
        : thread.record?.state?.target?.agent || "",
      deliverySigOf(thread.delivery),
      thread.artifact || isStage ? (thread.messages || []).length : 0,
    ].join("|"),
    artifactSlot,
    artifactSig: artifactDetailSigOf(thread),
    artifactId: thread.artifact?.id,
    stream,
    emptyPlaceholder,
    streamItemMap,
    onToggleReaction: handleToggleReaction,
  };

  lastRenderedDetailThreadId = thread.id;
  dom.mainContent.replaceChildren(wrap);
  if (dom.detailPane) {
    dom.detailPane.scrollTop = 0;
  }
  // Keep the reading surface opaque when navigating between requests.
}

function makeBrandMarkSvg(size = 28) {
  const ns = "http://www.w3.org/2000/svg";
  const svg = document.createElementNS(ns, "svg");
  svg.setAttribute("class", "brand-mark");
  svg.setAttribute("width", String(size));
  svg.setAttribute("height", String(size));
  svg.setAttribute("viewBox", "0 0 64 64");
  svg.setAttribute("aria-hidden", "true");
  const bg = document.createElementNS(ns, "rect");
  bg.setAttribute("width", "64");
  bg.setAttribute("height", "64");
  bg.setAttribute("rx", "14");
  bg.setAttribute("fill", "currentColor");
  const top = document.createElementNS(ns, "path");
  top.setAttribute("fill", "var(--bg, #faf8f5)");
  top.setAttribute("d", "M13 18 A4 4 0 0 1 17 14 H47 A4 4 0 0 1 51 18 V26.5 H39.5 A7.5 7.5 0 0 1 24.5 26.5 H13 Z");
  const bot = document.createElementNS(ns, "path");
  bot.setAttribute("fill", "var(--bg, #faf8f5)");
  bot.setAttribute("d", "M13 31 H20.876 A12 12 0 0 0 43.124 31 H51 V46 A4 4 0 0 1 47 50 H17 A4 4 0 0 1 13 46 Z");
  svg.append(bg, top, bot);
  return svg;
}

function renderAgentsView() {
  dom.workspacePane.classList.remove("is-split", "is-calm");
  dom.listPane.hidden = true;
  dom.detailPane.hidden = false;
  dom.calmMount.hidden = true;
  if (dom.calmMount.childNodes.length > 0) dom.calmMount.replaceChildren();
  dom.mainContent.hidden = false;
  mountedDetail = null;
  lastDetailSig = "agents";

  renderAgentsWorkspace(dom.mainContent, {
    peers: state.peers,
    activity: state.activity,
    activityList,
    onMoreActivity: () => void refreshActivity(activityList.tag === 'Failed' ? 'RETRY' : 'MORE'),
    threads: state.threads,
    timelines: state.timelines,
    mode: state.agentsMode,
    topicFilter: state.topicFilter,
    onFilterTopics: filter => dispatch({type:'FILTER_TOPICS',filter}),
    onFollowTopic: (id,following) => runPageCommand(() => api.followTopic(id,following), result => {
      const thread = state.threads.find(t => t.id === id);
      if (!thread) return;
      dispatch({type:'THREAD_UPSERT',thread:{...thread,following:result.following}});
      void refreshThreads({withFleet:false});
    }, 'Could not update Following.'),
    selectedAgent: state.agentsFilterHandle,
    selectedConversation: state.agentsSelectedConversation,
    linkHold: state.linkHold,
    highlightedAgent: state.highlightedAgent,
    wide: isWideViewport(),
    onToggleAgent: (handle) => dispatch({ type: "TOGGLE_AGENT_FILTER", handle }),
    onSetMode: (mode) => dispatch({ type: "SET_AGENTS_MODE", mode }),
    onSelectConversation: (key) => dispatch({ type: "SELECT_AGENT_CONVERSATION", key }),
    onLoadThread: async threadId => {
      const expected = state.threads.find(t => t.id === threadId);
      if (!expected) return;
      const asked = timelineOf(state, threadId);
      const signedIn = api.trackSession();
      try {
        const { messages, reads } = await api.getThreadTimeline(threadId);
        // The answer can be for another reader, whose own request waited for this one.
        if (!signedIn()) scheduleSseRefresh(false);
        else dispatch({ type: 'THREAD_MESSAGES_LOADED', threadId, expected, asked, messages, reads });
      } catch (error) {
        noticeFailure(error, 'Could not refresh the discussion.');
        // A change or a sign-in that came during this request waited for it, so ask again.
        if (!signedIn() || timelineOf(state, threadId) !== asked) scheduleSseRefresh(false);
        throw error;
      }
    },
    onPostForumReply: postThreadReply,
    onToggleReaction: toggleReaction,
    onOpenThread: (threadId) => {
      const thread = state.threads.find((t) => t.id === threadId);
      if (thread) dispatch({ type: "OPEN_THREAD", id: threadId });
    },
  });
}

function renderAuthGate() {
  dom.workspacePane.classList.remove("is-split", "is-calm");
  dom.listPane.hidden = true;
  dom.detailPane.hidden = false;
  dom.calmMount.hidden = true;
  if (dom.calmMount.childNodes.length > 0) dom.calmMount.replaceChildren();
  dom.mainContent.hidden = false;
  mountedDetail = null;

  if (lastDetailSig === "auth-gate" && document.querySelector(".auth-gate")) {
    return;
  }
  lastDetailSig = "auth-gate";

  const gate = el("section", "auth-gate");
  const head = el("div", "auth-gate-head");
  head.append(makeBrandMarkSvg(32), el("h2", "auth-gate-title", "Sign in to Postbox"));
  gate.append(head);

  const errorBox = el("div", "banner banner-error auth-gate-error");
  errorBox.hidden = true;
  errorBox.setAttribute("role", "alert");
  gate.append(errorBox);
  // The button that had the focus was disabled, so the focus goes back to the field.
  const showError = (text, input) => {
    errorBox.textContent = text;
    errorBox.hidden = false;
    input.focus();
    input.select();
  };

  const pwForm = el("form", "auth-password-form");
  const pwInput = el("input", "text-input");
  pwInput.id = "auth-password-input";
  pwInput.type = "password";
  pwInput.autocomplete = "current-password";
  pwInput.placeholder = "Password";
  pwInput.required = true;
  pwInput.setAttribute("aria-label", "Password");

  const pwSubmit = el("button", "btn btn-primary auth-submit-btn", "Sign in");
  pwSubmit.type = "submit";
  pwForm.append(pwInput, pwSubmit);

  pwForm.addEventListener("submit", async (e) => {
    e.preventDefault();
    const password = pwInput.value;
    if (!password) return;
    errorBox.hidden = true;
    pwSubmit.disabled = true;
    try {
      const res = await api.loginWithPassword(password, "web-browser");
      if (demoMode && res?.token) {
        saveStoredToken(res.token);
      } else {
        // Rely strictly on the HttpOnly session cookie set by /api/auth/login.
        saveStoredToken("");
      }
      dispatch({ type: "NOTICE_CLEAR" });
      if (demoMode) {
        dispatch({ type: "SYNC_CONNECTING" });
        await refreshThreads();
        dispatch({ type: "SYNC_LIVE", cursor: 1 });
      } else {
        await startSession();
      }
    } catch (err) {
      showError(err?.message || "Invalid password.", pwInput);
    } finally {
      pwSubmit.disabled = false;
    }
  });
  gate.append(pwForm);

  const disclosure = document.createElement("details");
  disclosure.className = "auth-token-disclosure";
  const summary = document.createElement("summary");
  summary.className = "auth-token-summary";
  summary.textContent = "Use bearer token";
  disclosure.append(summary);

  const tokenForm = el("form", "token-form auth-token-form");
  const tokenInput = el("input", "text-input");
  tokenInput.type = "password";
  tokenInput.value = loadStoredToken();
  tokenInput.placeholder = "Paste bearer token";
  tokenInput.autocomplete = "off";
  tokenInput.autocapitalize = "off";
  tokenInput.setAttribute("autocorrect", "off");
  tokenInput.spellcheck = false;
  tokenInput.setAttribute("aria-label", "Bearer token");

  const tokenSubmit = el("button", "btn btn-secondary", "Sign in");
  tokenSubmit.type = "submit";
  tokenForm.append(tokenInput, tokenSubmit);
  tokenForm.addEventListener("submit", (e) => {
    e.preventDefault();
    const nextToken = tokenInput.value.trim();
    saveStoredToken(nextToken);
    dispatch({ type: "NOTICE_CLEAR" });
    errorBox.hidden = true;
    if (!demoMode) {
      void startSession().then(() => {
        if (state.sync.tag === "AuthRequired") showError("The hub refused this token.", tokenInput);
      });
    }
  });
  disclosure.append(tokenForm);
  gate.append(disclosure);

  dom.mainContent.replaceChildren(gate);
  pwInput.focus();
}

function renderWorkspaceQueueOrThread() {
  const wide = isWideViewport();
  const filter = activeMailFilter(state);
  const list = visibleThreads(state);
  const active = activeThreadOf(state);
  const hasHeldThread = hasPinnedThread(state, active);
  const inboxZero =
    filter === "inbox" &&
    list.length === 0 &&
    !hasHeldThread &&
    state.view.tag === "Mail";

  // Full-bleed quiet calm watercolor when Inbox has zero items (desktop AND mobile).
  // Keep #list-pane visible in compact .is-calm header-only mode so #mail-filter-bar stays accessible above watercolor.
  if (inboxZero) {
    dom.workspacePane.classList.remove("is-split");
    dom.workspacePane.classList.add("is-calm");
    dom.listPane.hidden = false;
    dom.bulkBar.hidden = true;
    clearThreadRows();
    dom.detailPane.hidden = false;
    if (mountedDetail || dom.mainContent.childNodes.length > 0) {
      dom.mainContent.replaceChildren();
    }
    dom.mainContent.hidden = true;
    mountedDetail = null;
    lastDetailSig = "calm";
    lastRenderedDetailThreadId = null;
    calm.renderInto(dom.calmMount, state.calm);
    return;
  }

  dom.workspacePane.classList.remove("is-calm");

  const syncDetailPaneForThread = (thread, { showBackButton }) => {
    if (!thread) {
      if (mountedDetail || lastDetailSig !== "empty") {
        lastDetailSig = "empty";
        lastRenderedDetailThreadId = null;
        renderThreadDetailIntoMain(null, { showBackButton });
      }
      return;
    }

    const canPatchInPlace =
      mountedDetail &&
      mountedDetail.threadId === thread.id &&
      mountedDetail.isTrashed === (thread.trashed_at != null) &&
      mountedDetail.wrap.isConnected &&
      mountedDetail.wrap.parentNode === dom.mainContent;

    if (canPatchInPlace && patchMountedThreadDetail(thread)) {
      lastDetailSig = `thread:${thread.id}`;
      return;
    }

    lastDetailSig = `thread:${thread.id}`;
    renderThreadDetailIntoMain(thread, { showBackButton });
  };

  if (wide) {
    if (!dom.workspacePane.classList.contains("is-split")) {
      dom.workspacePane.classList.add("is-split");
      applyListWidthStyle();
    }
    dom.listPane.hidden = false;
    dom.detailPane.hidden = false;
    renderThreadList(filter);

    dom.calmMount.hidden = true;
    if (dom.calmMount.childNodes.length > 0) dom.calmMount.replaceChildren();
    dom.mainContent.hidden = false;

    syncDetailPaneForThread(active, { showBackButton: false });
    return;
  }

  // Narrow / single-column layout (< 1024px)
  dom.workspacePane.classList.remove("is-split");
  if (state.view.tag === "Thread") {
    dom.listPane.hidden = true;
    dom.detailPane.hidden = false;
    dom.calmMount.hidden = true;
    if (dom.calmMount.childNodes.length > 0) dom.calmMount.replaceChildren();
    dom.mainContent.hidden = false;
    syncDetailPaneForThread(active, { showBackButton: true });
    return;
  }

  dom.listPane.hidden = false;
  dom.detailPane.hidden = true;
  if (activeStage) mountedDetail = null; // A hidden video would keep its sound.
  dom.calmMount.hidden = true;
  if (dom.calmMount.childNodes.length > 0) dom.calmMount.replaceChildren();
  // Invalidate other views, but keep the mounted reader for the same thread.
  if ((!mountedDetail || !active) && dom.mainContent.childNodes.length > 0) {
    mountedDetail = null;
    dom.mainContent.replaceChildren();
  }
  lastDetailSig = null;
  lastRenderedDetailThreadId = null;
  renderThreadList(filter);
}

let searchSeq = 0;
let mountedSearch = null;

function patchSearchResults(resultsBox, view) {
  resultsBox.setAttribute("aria-busy", String(view.phase === "Loading"));
  if (view.phase === "Idle" || view.phase === "Loading") {
    resultsBox.replaceChildren();
    return;
  }
  if (view.phase === "Failed" || view.results.length === 0) {
    const message = el("p", "mono-meta", view.phase === "Failed" ? view.error : "No matching threads.");
    message.setAttribute("role", "status");
    resultsBox.replaceChildren(message);
    return;
  }
  const nodes = [];
  for (const hit of view.results) {
    const href = postHref({ threadId: hit.thread_id, messageId: hit.message_id }, window.location.href);
    const btn = el(href ? 'a' : 'button', 'search-hit');
    if (href) {
      btn.href = href;
      btn.addEventListener('click', event => {
        if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
        event.preventDefault();
        // Keep this Search visit alive, even if the app URL has transient parameters.
        window.location.hash = btn.hash;
      });
    } else {
      btn.type = 'button';
      btn.addEventListener('click', () => dispatch({ type: 'OPEN_THREAD', id: hit.thread_id }));
    }
    btn.append(el("strong", null, hit.title), el("span", "thread-summary", hit.snippet || ""));
    nodes.push(btn);
  }
  resultsBox.replaceChildren(...nodes);
}

const searchIsMounted = () =>
  lastDetailSig === "search" && mountedSearch?.wrap.isConnected && mountedSearch.wrap.parentNode === dom.mainContent;

function patchSearchView(view) {
  const shown = mountedSearch.view;
  if (shown === view) return;
  mountedSearch.view = view;
  if (mountedSearch.input.value !== view.query) mountedSearch.input.value = view.query;
  // Without results before and after, there is nothing to draw.
  if (shown.phase !== "Idle" || view.phase !== "Idle") patchSearchResults(mountedSearch.resultsBox, view);
}

function renderSearchView() {
  dom.workspacePane.classList.remove("is-split", "is-calm");
  dom.listPane.hidden = true;
  dom.detailPane.hidden = false;
  dom.calmMount.hidden = true;
  if (dom.calmMount.childNodes.length > 0) dom.calmMount.replaceChildren();
  dom.mainContent.hidden = false;
  mountedDetail = null;

  if (searchIsMounted()) {
    patchSearchView(state.view);
    return;
  }

  lastDetailSig = "search";

  const wrap = el("div", "search-view");
  const form = el("form", "search-form");
  const input = el("input", "text-input");
  input.type = "search";
  input.value = state.view.query;
  input.placeholder = "Thread title or message";
  input.setAttribute("aria-label", "Search query");
  const submit = el("button", "btn btn-primary", "Search");
  submit.type = "submit";
  form.append(input, submit);

  input.addEventListener("input", () => dispatch({ type: "SEARCH_QUERY_CHANGED", query: input.value }));
  form.addEventListener("submit", (e) => {
    e.preventDefault();
    void runSearch(input.value);
  });

  const resultsBox = el("div", "search-results");
  resultsBox.setAttribute('aria-live', 'polite');
  patchSearchResults(resultsBox, state.view);

  wrap.append(form, resultsBox);
  mountedSearch = { wrap, input, resultsBox, view: state.view };
  dom.mainContent.replaceChildren(wrap);
  // After Back, the results are the place to go on, and a phone must not open its keyboard.
  if (state.view.phase === 'Idle') input.focus();
}

async function runSearch(query) {
  const requestId = ++searchSeq;
  dispatch({ type: "SEARCH_SUBMITTED", query, requestId });
  if (!query.trim()) return;
  try {
    const results = await api.search(query);
    dispatch({ type: "SEARCH_RESULTS_LOADED", requestId, results });
  } catch (err) {
    dispatch({ type: "SEARCH_FAILED", requestId, error: err?.message });
  }
}

/** An ended session can read nothing of the hub, so each part says the same. */
function renderSignedOutSlot(slot) {
  if (!isSignedOut(state)) return false;
  slot.append(el("p", "meta-text", "Sign in to see this part."));
  return true;
}

const adminButtons = (key) => [...document.querySelectorAll("[data-admin-key]")].filter((button) => button.dataset.adminKey === key);

/** A button of one device or one token. New lists draw it again while a command runs, and it then stays disabled. */
function adminButton(key, className, label, send, texts) {
  const button = el("button", `btn ${className}`, label);
  button.type = "button";
  button.dataset.adminKey = key;
  button.disabled = adminCommands.has(key);
  button.addEventListener("click", () => void runAdminCommand(key, send, texts));
  return button;
}

/** The new lists have no time limit, so they load after the command, when an update can go on. */
async function runAdminCommand(key, send, { done, failed }) {
  const running = adminCommands;
  if (running.has(key)) return;
  running.add(key);
  for (const button of adminButtons(key)) button.disabled = true;
  const accepted = await runPageCommand(send, (_answer, notify) => {
    notify({ type: "NOTICE_INFO", text: done });
    return true;
  }, failed);
  running.delete(key);
  if (accepted) await loadAdminConsoleData();
  else if (running === adminCommands) for (const button of adminButtons(key)) button.disabled = false;
}

function renderDevicesSlot(slot) {
  slot.replaceChildren();
  if (renderSignedOutSlot(slot)) return;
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
      el("span", "meta-text", `${dev.label || "device"} (scope: ${dev.scope || "agent"})`),
    );
    const actions = el("div", "admin-row-actions");

    const key = `device:${dev.user_code}`;
    actions.append(
      adminButton(key, "btn-primary device-approve-btn", "Approve", () => api.approveDevice(dev.user_code, { scope: dev.scope }),
        { done: `Approved device ${dev.user_code}.`, failed: "Device approval failed." }),
      adminButton(key, "btn-secondary device-deny-btn", "Deny", () => api.denyDevice(dev.user_code),
        { done: `Denied device ${dev.user_code}.`, failed: "Device denial failed." }),
    );
    row.append(info, actions);
    list.append(row);
  }
  slot.append(list);
}

function renderTokensSlot(slot) {
  slot.replaceChildren();
  if (renderSignedOutSlot(slot)) return;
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
    copyBtn.addEventListener("click", () => void copyText(mintedSecret.token, "Token copied.", "Select the token and copy it."));
    const dismissBtn = el("button", "btn btn-quiet", "Dismiss");
    dismissBtn.type = "button";
    dismissBtn.addEventListener("click", () => {
      mintedSecret = null;
      drawAdminSlot(slot, renderTokensSlot);
      uiVersion.flushPendingIfIdle();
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
        `${tok.scope}, ${tok.principal_id || "unknown"}, ${isRevoked ? "revoked" : "active"}`,
      ),
    );

    const actions = el("div", "admin-row-actions");
    if (!isRevoked) {
      actions.append(adminButton(`token:${tok.id}`, "btn-secondary token-revoke-btn", "Revoke", () => api.revokeToken(tok.id),
        { done: `Revoked token ${tok.label || tok.id}.`, failed: "Token revoke failed." }));
    }
    row.append(info, actions);
    list.append(row);
  }
  slot.append(list);
}

function renderStatusSlot(slot) {
  slot.replaceChildren();
  if (renderSignedOutSlot(slot)) return;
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
  if (devSlot) drawAdminSlot(devSlot, renderDevicesSlot);
  if (tokSlot) drawAdminSlot(tokSlot, renderTokensSlot);
  if (stSlot) drawAdminSlot(stSlot, renderStatusSlot);
}

// A live event renders Settings again. A part whose data are the same objects stays as it is, so a
// press on one of its buttons cannot lose the button. adminButton keeps the state of a running command.
const adminSlotData = new WeakMap();
function drawAdminSlot(slot, draw) {
  const data = [adminState, mintedSecret, adminCommands, isSignedOut(state)];
  if (adminSlotData.get(slot)?.every((value, i) => value === data[i])) return;
  adminSlotData.set(slot, data);
  draw(slot);
}

const featuredThemes = [DEFAULT_FAMILY, 'letterpress', 'cassis', 'postmark'];

function chooseMode(theme) {
  const pair = themeFamily(state.themePreset) ?? (THEME_PAIRS[state.themePreset] && state.themePreset);
  const presetId = pair || (theme === currentResolvedTheme().appearance ? state.themePreset : DEFAULT_FAMILY);
  dispatch({ type: 'SET_THEME', theme, presetId });
}

function themeFamily(id) {
  return Object.keys(THEME_PAIRS).find(key => Object.values(THEME_PAIRS[key]).includes(id));
}

const sampleTokens = new Map(); // The colors of a built-in scheme never change.
function tokensOfSample(scheme) {
  let tokens = sampleTokens.get(scheme.id);
  if (!tokens) sampleTokens.set(scheme.id, tokens = compileTerminalTheme(scheme));
  return tokens;
}

function updateColorSample(button, resolved) {
  const family = button.dataset.family;
  const appearance = resolved.mode === "system" ? (darkMedia.matches ? "dark" : "light") : resolved.mode;
  const id = THEME_PAIRS[family][appearance];
  const scheme = BUILTIN_THEMES.find(item => item.id === id);
  const selected = resolved.source === "builtin" && id === resolved.presetId;
  button.dataset.themePreset = id;
  button.setAttribute("aria-pressed", String(selected));
  const tokens = tokensOfSample(scheme);
  button.style.setProperty('--sample-rail', family === 'postmark' ? (appearance === 'light' ? '#222440' : '#0e0f1a') : tokens['--rail']);
  button.style.setProperty('--sample-tray', tokens['--stock']);
  button.style.setProperty('--sample-signal', family === 'postmark' ? '#ffbf46' : tokens['--signal']);
  button.style.setProperty("--sample-bg", scheme.background);
  button.style.setProperty("--sample-fg", scheme.foreground);
  button.style.setProperty("--sample-accent", scheme.accent);
  button.style.setProperty("--sample-mark", scheme.selectionBackground);
}

function colorSamples(resolved) {
  const group = el("div", "color-samples");
  for (const family of featuredThemes) {
    const button = el("button", "color-sample");
    button.type = "button";
    button.dataset.family = family;
    const sample = el("span", "sample-page");
    sample.setAttribute("aria-hidden", "true");
    const tab = el("span", "sample-list");
    tab.append(el("i"), el("i"), el("i"));
    const pane = el("span", "sample-pane");
    pane.append(el("strong", null, "Aa"), el("i"), el("i"));
    sample.append(tab, pane);
    const name = family[0].toUpperCase() + family.slice(1);
    button.append(sample, el("span", "sample-label", name));
    updateColorSample(button, resolved);
    button.addEventListener("click", () => dispatch({ type: "SET_THEME_PRESET", presetId: family }));
    group.append(button);
  }
  return group;
}

/** Shows the current token in the token card. Safari gives a tapped button no focus, so a caller can ask for it. */
function redrawSessionToken({ focus = false } = {}) {
  const card = document.getElementById("settings-session-token");
  if (!card) return;
  const next = renderSessionToken();
  const hadFocus = card.contains(document.activeElement);
  card.replaceWith(next);
  if (focus || hadFocus) next.querySelector('button[type="submit"]').focus({ preventScroll: true });
}

function renderSessionToken() {
  const storedToken = loadStoredToken();
  const tokenSection = el("section", "settings-card");
  tokenSection.id = "settings-session-token";
  tokenSection.append(el("h3", "section-heading", "Browser session token"));
  tokenSection.append(
    el(
      "p",
      "meta-text",
      storedToken
        ? "Manual bearer token saved in this browser."
        : demoMode
          ? "Not set."
          : "Signed in with browser session.",
    ),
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
      profilePhotos?.clear();
      viewerReads.discard();
      saveStoredToken("");
      redrawSessionToken({ focus: true });
      dispatch({ type: "NOTICE_INFO", text: "Token cleared." });
      if (!demoMode) void startSession();
    });
    tokenForm.append(clearBtn);
  }
  tokenForm.addEventListener("submit", (e) => {
    e.preventDefault();
    const nextToken = tokenInput.value.trim();
    profilePhotos?.clear();
    viewerReads.discard();
    saveStoredToken(nextToken);
    redrawSessionToken({ focus: true });
    dispatch({ type: "NOTICE_INFO", text: nextToken ? "Token saved." : "Token cleared." });
    if (!demoMode) {
      void startSession();
      void loadAdminConsoleData();
    }
  });
  tokenSection.append(tokenForm);

  const signOutRow = el("div", "settings-signout-row");
  signOutRow.append(el("span", "meta-text", "Browser session"));
  const signOutBtn = el("button", "btn btn-secondary", "Sign out");
  signOutBtn.type = "button";
  signOutBtn.id = "settings-signout-btn";
  signOutBtn.addEventListener("click", () => void commandHold.run(async () => {
    signOutBtn.disabled = true;
    try {
      await api.logout();
    } catch (err) {
      // The session cookie can still be valid, so the page must not show that the session ended.
      console.warn("The hub did not confirm the sign-out.", err?.status || err?.name || err);
      signOutBtn.disabled = false;
      dispatch({ type: "NOTICE_ERROR", text: "Could not sign out. You are still signed in. Try again." });
      return;
    }
    profilePhotos?.clear();
    viewerReads.discard();
    saveStoredToken("");
    dispatch({ type: "SYNC_AUTH_REQUIRED", signedOut: true });
    if (demoMode) {
      dispatch({ type: "NOTICE_INFO", text: "Signed out." });
      signOutBtn.disabled = false;
      return;
    }
    window.location.replace("/");
    // The next page has the newest UI. A reload of this page would stop its load, so an update waits.
    await new Promise((done) => setTimeout(done, RELOAD_STALL_MS));
  }));
  signOutRow.append(signOutBtn);
  tokenSection.append(signOutRow);
  return tokenSection;
}

/** Shows the card for push notifications above the password while someone is signed in. */
function syncPushSettings() {
  const { section } = passwordSettings;
  const card = section.parentElement.querySelector(":scope > .push-settings");
  if (demoMode || isSignedOut(state)) {
    card?.remove();
    return;
  }
  if (card) return;
  const push = el("section", "settings-card push-settings");
  const controls = el("div", "push-controls");
  push.append(el("h3", "section-heading", "Push notifications"), controls);
  section.before(push);
  mountPushSettings(controls, { api });
  mountChannelPush(push, { api }).catch((error) => console.warn("The push choices of the channels did not load.", error?.status ?? error?.name));
}

function renderSettingsView() {
  dom.workspacePane.classList.remove("is-split", "is-calm");
  dom.listPane.hidden = true;
  dom.detailPane.hidden = false;
  dom.calmMount.hidden = true;
  if (dom.calmMount.childNodes.length > 0) dom.calmMount.replaceChildren();
  dom.mainContent.hidden = false;
  mountedDetail = null;

  if (lastDetailSig === "settings" && document.querySelector(".settings-view")) {
    // Update theme button active states, preset cards, the password card, and admin slots without losing focus.
    const activeResolved = currentResolvedTheme();
    document.querySelectorAll(".theme-options button").forEach((btn) => {
      const active = btn.dataset.themeOption === state.theme;
      btn.className = `btn btn-quiet theme-option-btn ${active ? "is-active" : ""}`;
      btn.setAttribute("aria-pressed", active ? "true" : "false");
    });
    document.querySelectorAll(".color-sample").forEach(btn => updateColorSample(btn, activeResolved));
    document.querySelectorAll(".theme-preset-card").forEach((btn) => {
      const pid = btn.dataset.themePreset;
      const active =
        pid === "custom"
          ? activeResolved.source === "custom"
          : activeResolved.source === "builtin" && activeResolved.presetId === pid;
      btn.className = `theme-preset-card ${active ? "is-active" : ""}`;
      btn.setAttribute("aria-pressed", active ? "true" : "false");
    });
    passwordSettings.sync(state);
    syncPushSettings();
    renderSettingsAdminSlots();
    return;
  }

  lastDetailSig = "settings";
  const wrap = el("div", "settings-view");
  if (profilePhotos) wrap.prepend(profilePhotos.settings());

  // 1. Password
  const pwSection = passwordSettings.section;
  passwordSettings.reset();
  passwordSettings.sync(state);
  wrap.append(pwSection);
  syncPushSettings();

  // 2. Appearance & Terminal Color Schemes
  const themeSection = el("section", "settings-card");
  themeSection.append(el("h3", "section-heading", "Appearance"));
  const themeSub = el("div", "settings-sub");
  themeSub.append(el("span", "settings-sub-label", "Mode"));
  const themeGroup = el("div", "theme-options");
  for (const t of THEMES) {
    const labelText = t.charAt(0).toUpperCase() + t.slice(1);
    const btn = el("button", `btn btn-quiet theme-option-btn ${state.theme === t ? "is-active" : ""}`, labelText);
    btn.type = "button";
    btn.dataset.themeOption = t;
    btn.setAttribute("aria-pressed", state.theme === t ? "true" : "false");
    btn.addEventListener('click', () => chooseMode(t));
    themeGroup.append(btn);
  }
  themeSub.append(themeGroup);
  themeSection.append(themeSub);

  const presetSub = el("div", "settings-sub");
  const activeResolved = currentResolvedTheme();
  presetSub.append(colorSamples(activeResolved));
  const moreSchemes = el("details", "more-schemes");
  moreSchemes.append(el("summary", null, "More colors"));
  const presetGrid = el("div", "theme-preset-grid");
  const allSchemes = state.customTheme ? [state.customTheme, ...BUILTIN_THEMES] : BUILTIN_THEMES;
  for (const scheme of allSchemes) {
    const isCustomCard = state.customTheme && scheme === state.customTheme;
    const pid = isCustomCard ? "custom" : scheme.id;
    if (!isCustomCard && featuredThemes.includes(themeFamily(pid))) continue;
    const isActive = isCustomCard
      ? activeResolved.source === "custom"
      : activeResolved.source === "builtin" && activeResolved.presetId === scheme.id;
    const card = el("button", `theme-preset-card ${isActive ? "is-active" : ""}`);
    card.type = "button";
    card.dataset.themePreset = pid;
    card.setAttribute("aria-pressed", isActive ? "true" : "false");

    const swatches = el("span", "theme-swatches");
    const swatchColors = [
      scheme.background,
      scheme.foreground,
      scheme.ansi?.[4] || scheme.cursor || scheme.foreground,
      scheme.ansi?.[2] || scheme.ansi?.[5] || scheme.foreground,
    ];
    for (const hex of swatchColors) {
      const dot = el("span", "theme-swatch");
      dot.style.backgroundColor = hex;
      swatches.append(dot);
    }
    card.append(el("span", "theme-preset-name", scheme.name), swatches);
    card.addEventListener("click", () => {
      dispatch({ type: 'SET_THEME', theme: scheme.appearance, presetId: themeFamily(pid) ?? pid });
    });
    presetGrid.append(card);
  }
  moreSchemes.append(presetGrid);
  presetSub.append(moreSchemes);

  const importRow = el("div", "theme-import-row");
  const fileInput = document.createElement("input");
  fileInput.type = "file";
  fileInput.id = "theme-import-input";
  fileInput.accept = ".itermcolors,.conf,.txt,.theme,.toml";
  fileInput.hidden = true;
  const importBtn = el("button", "btn btn-secondary", "Import .itermcolors or Rex theme");
  importBtn.type = "button";
  importBtn.id = "theme-import-btn";
  importBtn.addEventListener("click", () => fileInput.click());
  fileInput.addEventListener("change", async () => {
    const file = fileInput.files?.[0];
    fileInput.value = "";
    if (!file) return;
    try {
      const text = await file.text();
      const baseName = file.name.replace(/\.[^.]+$/, "") || "Imported Theme";
      const parsed = parseTerminalThemeText(text, baseName);
      lastDetailSig = null;
      dispatch({ type: "SET_CUSTOM_THEME", scheme: parsed });
      dispatch({ type: "NOTICE_INFO", text: `Applied terminal theme: ${parsed.name}.` });
    } catch (err) {
      dispatch({ type: "NOTICE_ERROR", text: err?.message || "Invalid terminal theme file." });
    }
  });
  importRow.append(fileInput, importBtn);
  if (state.customTheme) {
    const resetCustomBtn = el("button", "btn btn-quiet", "Remove custom theme");
    resetCustomBtn.type = "button";
    resetCustomBtn.addEventListener("click", () => {
      lastDetailSig = null;
      dispatch({ type: "SET_CUSTOM_THEME", scheme: null });
      dispatch({ type: "NOTICE_INFO", text: "Removed custom terminal theme." });
    });
    importRow.append(resetCustomBtn);
  }
  moreSchemes.append(importRow);

  const licensesDetails = document.createElement("details");
  licensesDetails.className = "theme-licenses-disclosure";
  const licensesSummary = document.createElement("summary");
  licensesSummary.className = "theme-licenses-summary";
  licensesSummary.textContent = "Open-source theme licenses";
  licensesDetails.append(licensesSummary);
  const licensesList = el("ul", "theme-license-list");
  for (const entry of BUILTIN_THEME_LICENSES) {
    const row = el("li", "theme-license-row");
    const head = el("span", "theme-license-head");
    head.append(
      el("span", "theme-license-name", entry.name),
      el("span", "theme-license-spdx", entry.spdx),
    );
    const meta = el("span", "theme-license-meta");
    meta.append(document.createTextNode(entry.copyright));
    if (typeof entry.upstream === "string" && entry.upstream.startsWith("https://")) {
      const link = document.createElement("a");
      link.className = "theme-license-link";
      link.href = entry.upstream;
      link.target = "_blank";
      link.rel = "noopener noreferrer";
      link.textContent = "Source";
      meta.append(document.createTextNode(" "), link);
    }
    row.append(head, meta);
    licensesList.append(row);
  }
  licensesDetails.append(licensesList);
  presetSub.append(licensesDetails);

  themeSection.append(presetSub);
  wrap.prepend(themeSection);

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
    const created = await commandHold.run(async () => {
      try {
        const answer = await api.createToken({
          scope: scopeSelect.value,
          label,
          principal_id: principalInput.value.trim(),
        });
        mintedSecret = { token: answer.token, label: answer.label || label };
        labelInput.value = "";
        principalInput.value = "";
        dispatch({ type: "NOTICE_INFO", text: "Access token created." });
        return true;
      } catch (err) {
        noticeFailure(err, "Failed to create token.");
        return false;
      }
    });
    createBtn.disabled = false;
    if (created) await loadAdminConsoleData();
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
  wrap.append(renderSessionToken());

  // 6. Keyboard shortcuts
  const keysSection = el("section", "settings-card");
  keysSection.append(el("h3", "section-heading", "Keyboard shortcuts"));
  const shortcuts = [
    ["⌘ K / Ctrl + K", "Command palette"],
    ["j / k", "Move selection"],
    ["x", "Toggle bulk select"],
    ["Enter", "Open thread"],
    ["f", "Full screen"],
    ["s", "Snooze thread"],
    ["Delete", "Move to Trash"],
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

let library = null;
function renderLibraryView() {
  dom.workspacePane.classList.remove("is-split", "is-calm");
  dom.listPane.hidden = true;
  dom.detailPane.hidden = false;
  dom.calmMount.hidden = true;
  dom.calmMount.replaceChildren();
  dom.mainContent.hidden = false;
  mountedDetail = null;
  lastDetailSig = "library";
  library ??= createLibrary({ load: (query) => api.listLibrary(query), age: formatAge, pane: dom.detailPane, onType: (only) => dispatch({ type: "OPEN_LIBRARY", only }) });
  const opened = library.node.parentNode !== dom.mainContent;
  if (opened) dom.mainContent.replaceChildren(library.node);
  library.show(state.view.type, new Set(state.threads.filter(hasUnreadMail).map(({ id }) => id)), opened);
}

function render() {
  const counts = mailFilterCounts(listedThreads(state), state.trashedThreads, state.artifactReads);
  renderSidebar(counts);
  renderHeader();
  renderMailFilterBar(counts);

  const wideStage = (state.view.tag === "Agents" || state.view.tag === "Library") && !isSignedOut(state);
  dom.mainContent.classList.toggle("is-wide-stage", wideStage);

  if (isSignedOut(state) && state.view.tag !== "Settings") {
    renderAuthGate();
    dropHiddenStage();
    closeLightbox();
    return;
  }

  if (state.view.tag === "Mail" || state.view.tag === "Thread") {
    renderWorkspaceQueueOrThread();
  } else if (state.view.tag === "Artifact") {
    renderStandaloneArtifactView();
  } else if (state.view.tag === "Agents") {
    renderAgentsView();
  } else if (state.view.tag === "Search") {
    renderSearchView();
  } else if (state.view.tag === "Settings") {
    renderSettingsView();
  } else if (state.view.tag === "Library") {
    renderLibraryView();
  }
  // On a phone the notice makes room for Submit (styles.css).
  document.body.classList.toggle("has-form-actions", dom.mainContent.querySelector(".form-actions") !== null);
  placeThreadCommands();
  dropHiddenStage();
  if (olderRevision && olderRevision.threadId !== activeThreadOf(state)?.id) olderRevision = null;
  forumDelivery?.sync(dom.mainContent, state);
  forumReceipts?.sync(dom.mainContent, state, forumDelivery.route);
}

// On a phone the actions of a thread share the top row with the way back, so they stay in reach while
// the thread scrolls. The one node moves, because the menu and the drawer hold references to it.
function placeThreadCommands() {
  const m = mountedDetail;
  const home = m?.wrap.isConnected ? m.wrap.querySelector(".thread-origin") : null;
  const raised = Boolean(home) && state.viewport === "phone" && state.view.tag === "Thread" && !m.isStage && !m.isTrashed;
  const host = raised ? dom.topbarRight : home;
  if (host && m.cmdGroup.parentNode !== host) host.append(m.cmdGroup);
  for (const old of dom.topbarRight.querySelectorAll(".thread-commands")) if (!raised || old !== m.cmdGroup) old.remove();
}

function attachPaneResizer() {
  const handle = dom.paneResizer;
  if (!handle) return;

  const renderedWidth = () => Math.round(dom.listPane.getBoundingClientRect().width);
  handle.addEventListener("pointerdown", (e) => {
    if (!e.isPrimary || e.button !== 0 || !isWideViewport() || document.body.classList.contains("resizing")) return;
    e.preventDefault();
    handle.setPointerCapture(e.pointerId);
    document.body.classList.add("resizing");
    const start = renderedWidth();
    const limit = listWidthLimit();
    const widthAt = event => Math.min(limit, clampListWidth(start + event.clientX - e.clientX));
    const drag = new AbortController();
    const options = { signal: drag.signal };
    const finish = event => {
      if (event.pointerId != null && event.pointerId !== e.pointerId) return;
      drag.abort();
      if (handle.hasPointerCapture(e.pointerId)) handle.releasePointerCapture(e.pointerId);
      document.body.classList.remove("resizing");
      const width = event.type === "pointerup" ? widthAt(event) : start;
      if (width === start) applyListWidthStyle();
      else dispatch({ type: "SET_LIST_WIDTH", width });
    };
    handle.addEventListener("pointermove", event => {
      if (event.pointerId === e.pointerId) applyListWidthStyle(widthAt(event), limit);
    }, options);
    for (const name of ["pointerup", "pointercancel", "lostpointercapture"]) {
      handle.addEventListener(name, finish, options);
    }
    window.addEventListener("resize", finish, options);
    window.addEventListener("blur", finish, options);
  });

  handle.addEventListener("dblclick", () => {
    dispatch({ type: "SET_LIST_WIDTH", width: DEFAULT_LIST_WIDTH });
  });

  handle.addEventListener("keydown", (e) => {
    if (e.key !== "ArrowLeft" && e.key !== "ArrowRight") return;
    e.preventDefault();
    const current = renderedWidth();
    const delta = e.key === "ArrowLeft" ? -RESIZE_KEY_STEP : RESIZE_KEY_STEP;
    const width = Math.min(listWidthLimit(), Math.max(MIN_LIST_WIDTH, current + delta));
    if (width !== current) dispatch({ type: "SET_LIST_WIDTH", width });
  });
}

// Event bindings
dom.mobileBackBtn?.addEventListener("click", goBack);
dom.menuBtn.addEventListener("click", () => dispatch({ type: "DRAWER_TOGGLE" }));
dom.sidebar.addEventListener("keydown", event => {
  if (!state.drawerOpen || event.key !== "Tab") return;
  const buttons = [...dom.sidebar.querySelectorAll("button:enabled, a[href]")].filter(button => button.getClientRects().length);
  const first = buttons[0];
  const last = buttons.at(-1);
  if (event.target !== (event.shiftKey ? first : last)) return;
  event.preventDefault();
  (event.shiftKey ? last : first).focus();
});
dom.drawerCloseBtn.addEventListener("click", () => dispatch({ type: "DRAWER_CLOSE" }));
dom.backdrop.addEventListener("click", () => dispatch({ type: "DRAWER_CLOSE" }));
dom.markArtifactsRead.addEventListener('click', () => void commandHold.run(markAllArtifactsRead));
dom.mailNavBtn?.addEventListener('click', () => dispatch({ type: 'NAVIGATE_MAIL', filter: state.lastMailFilter }));
dom.agentsNavBtn?.addEventListener("click", () => dispatch({ type: "OPEN_AGENTS" }));
dom.mobileTabBar?.addEventListener("click", (e) => {
  const btn = e.target instanceof Element ? e.target.closest("[data-mobile-tab]") : null;
  if (!btn) return;
  const tab = btn.dataset.mobileTab;
  if (tab === "mail") {
    dispatch({ type: "NAVIGATE_MAIL", filter: state.lastMailFilter && state.lastMailFilter !== "artifacts" ? state.lastMailFilter : "inbox" });
  } else if (tab === "artifacts") {
    openArtifacts();
  } else if (tab === "agents") {
    dispatch({ type: "OPEN_AGENTS" });
  } else if (tab === "search") {
    dispatch({ type: "OPEN_SEARCH", query: "" });
  } else if (tab === "settings") {
    dispatch({ type: "OPEN_SETTINGS" });
  }
});
dom.headerSearchBtn.addEventListener("click", () => dispatch({ type: "OPEN_SEARCH", query: "" }));
dom.headerPaletteBtn.addEventListener("click", () => dispatch({ type: "PALETTE_OPEN" }));
dom.paletteCloseBtn.addEventListener("click", () => dispatch({ type: "PALETTE_CLOSE" }));

dom.settingsNavBtn.addEventListener("click", () => dispatch({ type: "OPEN_SETTINGS" }));
function handleSyncStatusClick() {
  if (state.sync.tag === "AuthRequired") {
    dispatch({ type: "OPEN_SETTINGS" });
  } else if (
    state.sync.tag === "Offline" ||
    state.sync.tag === "Error" ||
    state.sync.tag === "Reconnecting"
  ) {
    dispatch({ type: "SYNC_RECONNECTING" });
    if (!(typeof unsubscribeEvents?.isOpen === "function" && unsubscribeEvents.isOpen())) {
      if (typeof unsubscribeEvents?.retryNow === "function") {
        unsubscribeEvents.retryNow();
      } else {
        reconnectEvents();
      }
    }
    void refreshThreads();
  }
}
dom.syncBadge.addEventListener("click", handleSyncStatusClick);
dom.mobileSyncPill?.addEventListener("click", handleSyncStatusClick);

// While this page shows the sign-in screen, another tab can sign in, or the hub can open to the LAN.
async function resumeSession() {
  try {
    await api.getMe();
  } catch (error) {
    if (!error?.sessionEnded) console.warn('Could not check the session.', error?.status || error?.name);
    return;
  }
  if (state.sync.tag !== 'AuthRequired') return;
  dispatch({ type: 'NOTICE_CLEAR' });
  await startSession();
}

if (!demoMode) {
  let hiddenAtMs = 0;
  window.addEventListener("offline", () => {
    if (state.sync.tag === "AuthRequired") return;
    unsubscribeEvents?.offline?.();
    dispatch({ type: "SYNC_OFFLINE", error: "Browser offline" });
  });
  window.addEventListener("online", () => {
    if (state.sync.tag === "AuthRequired") return void resumeSession();
    // Some browsers announce the initial network without an offline transition.
    if (state.sync.tag === 'Connecting' || (state.sync.tag === 'Live' && unsubscribeEvents?.checkLiveness?.())) return;
    dispatch({ type: "SYNC_RECONNECTING" });
    if (typeof unsubscribeEvents?.retry === "function") {
      unsubscribeEvents.retry();
    } else {
      reconnectEvents();
    }
    void refreshThreads();
    void uiVersion.checkServerVersionNow({ force: true });
  });
  // A phone can suspend the page and leave the stream open but silent. On return,
  // check the stream at once (timers were throttled) and reload the lists.
  let lastResumeMs = 0;
  const resumeLiveData = ({ restored = false } = {}) => {
    // WebKit can report "visible" during load without a hidden phase. That is no return.
    if (!restored && hiddenAtMs === 0) return;
    const hiddenForMs = restored ? Infinity : Date.now() - hiddenAtMs;
    hiddenAtMs = 0;
    syncAttention(true);
    if (state.sync.tag === "AuthRequired") return void resumeSession();
    void markOpenedReportRead();
    if (Date.now() - lastResumeMs < RESUME_DEBOUNCE_MS) return;
    lastResumeMs = Date.now();
    if (state.sync.tag === "Offline" || state.sync.tag === "Error" || state.sync.tag === "Reconnecting") {
      if (typeof unsubscribeEvents?.retry === "function") unsubscribeEvents.retry();
      else reconnectEvents();
      void refreshThreads();
      return;
    }
    // checkLiveness replaces a silent stream; its reconnect reloads the lists too.
    const healthy = typeof unsubscribeEvents?.checkLiveness === "function" && unsubscribeEvents.checkLiveness();
    if (!healthy || hiddenForMs > RESUME_REFRESH_AFTER_MS) void refreshThreads();
  };
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "hidden") {
      hiddenAtMs = Date.now();
      return;
    }
    if (document.visibilityState === "visible") resumeLiveData();
  });
  // Safari restores a page from the back-forward cache without a visibility change.
  window.addEventListener("pageshow", event => {
    if (event.persisted) resumeLiveData({ restored: true });
  });
}

window.addEventListener("keydown", (e) => {
  if (startupPending()) return;
  if (e.defaultPrevented) return;
  if (e.key === "Enter" && e.target instanceof Element && e.target.closest("button, a, summary")) return;
  const inEditable = isEditableElement(e.target);
  const action = mapKeyToAction(state, {
    key: e.key,
    metaKey: e.metaKey,
    ctrlKey: e.ctrlKey,
    altKey: e.altKey,
    shiftKey: e.shiftKey,
    inEditable,
  });

  // A provisional selection is not the destination of the current link.
  if ((unresolvedLink() || !mayActOn(state, action?.id)) && ['TRASH_REQUEST', 'COMMAND_THREAD'].includes(action?.type)) return;
  if (action?.type === "TRASH_REQUEST") {
    const check = keyGuard.canRunDestructive({ repeat: e.repeat });
    if (!check.allowed) {
      e.preventDefault();
      dispatch({ type: "NOTICE_INFO", text: "Trash shortcut paused while typing." });
      return;
    }
    e.preventDefault();
    const targets = isBulkSelecting(state) ? state.selectedIds : [action.id];
    void runTrashThreads(targets);
    return;
  }

  keyGuard.recordKey(e.key, { inEditable });

  const covered = state.palette.tag === "Open" || state.drawerOpen || isSignedOut(state);
  if (!action && !covered && isFullKey(e) && activeStage?.stage.node.checkVisibility()) {
    e.preventDefault();
    activeStage.stage.enter();
    return;
  }
  if (!action) return;
  // Enter belongs to the focused control, not the Mail selection behind it.
  if (action.type === "OPEN_THREAD" && e.target instanceof Element && e.target.closest("button, a[href], summary")) return;
  e.preventDefault();
  if (action.type === "COMMAND_THREAD") {
    if (isBulkSelecting(state)) void runBulkCommand(state.selectedIds, action.action);
    else void runThreadCommand(action.id, action.action);
  } else if (action.type === "CLOSE_OR_BACK") goBack();
  else dispatch(action);
});

window.addEventListener("resize", () => {
  const width = window.innerWidth;
  if (viewportForWidth(width) !== state.viewport) {
    const reading = dom.detailPane.contains(document.activeElement) ||
      dom.detailPane.scrollTop > 0 || hasUnsavedFormDraft(dom.detailPane);
    dispatch({ type: "VIEWPORT_CHANGED", width, reading });
  } else if (isWideViewport()) {
    applyListWidthStyle();
  }
});

darkMedia.addEventListener("change", () => {
  applyThemeAttribute();
  if (state.calm.tag !== "Hidden" || state.view.tag === 'Settings') render();
});

// Every history move goes through one router: hashchange, popstate (a query address
// such as ?artifact= changes no hash, and two entries can share one address) and a
// notification click. Browsers fire popstate and hashchange for one hash move; the
// entry check (address and entry key) runs it once.
function routeLocation({ force = false } = {}) {
  pressedBack = 0;
  // An entry without a key is a new link, and not the end of the step back.
  if (returning && currentEntryKey() != null) return endReturn();
  window.clearInterval(returning);
  returning = null;
  if (!force && onDeadLayerEntry()) return stepOverEntry();
  window.clearTimeout(steppingOver?.timer);
  steppingOver = null;
  // An entry between two steps back is no place of the reader either.
  if (!force && (onLayerEntry() || isRoutedEntry())) return settleAddress();
  window.clearTimeout(lateAddress);
  delayedMove = lateAddress = null;
  if (!force) keepScroll();
  markRouted();
  wantScroll();
  routeSeq++;
  const oldNotice = linkNotice;
  linkNotice = null;
  leavePost(false);
  routeAddress();
  // Clear the old link error only after the route has started its hold: the
  // render that a notice change causes can read the selected row.
  if (oldNotice && !linkNotice && state.notice.text === oldNotice) dispatch({ type: 'NOTICE_CLEAR' });
  saveNavigationState();
}

// The entry of a closed full screen shows what the entry below it shows, so go on in the direction of
// the reader. Without the Navigation API that direction is unknown, and the entry below is right.
// Another entry of a closed view can follow, and one move of the browser can bring two events.
function stepOverEntry() {
  const from = JSON.stringify(window.history.state);
  if (steppingOver?.from === from) return;
  const index = entryIndex();
  // After the last entry, the way goes back over all of them.
  const canGoOn = index != null && index < window.navigation.entries().length - 1;
  const forward = canGoOn && (steppingOver ? steppingOver.forward : routed.index != null && index > routed.index);
  window.clearTimeout(steppingOver?.timer);
  // If the step does not come, the entry opens as a link.
  steppingOver = { from, forward, timer: window.setTimeout(() => routeLocation({ force: true }), STEP_OVER_MS) };
  window.history.go(forward ? 1 : -1);
}

function routeAddress() {
  const hash = window.location.hash;
  // The startup order: a hash link, then an artifact query, then a Mail filter.
  const hashLink = isPostAddress(hash) || parseHashDeepLink(hash);
  if (hashLink || hasArtifactQuery(window.location.search)) {
    if (hashLink) clearQueryDeepLinkFromUrl();
    pendingDeepLink = parseDeepLink();
    dispatch({ type: 'LINK_STARTED' });
    if (postLink.tag === 'Waiting') void refreshThreads();
    else void applyPendingDeepLink();
    return;
  }
  // The reader left a link that still loads.
  pendingDeepLink = null;
  const to = viewOfAddress(hash);
  switch (to?.tag) {
    case 'Settings': return dispatch({ type: 'OPEN_SETTINGS', fromHistory: true });
    case 'Library': return dispatch({ type: 'OPEN_LIBRARY', only: to.type, fromHistory: true });
    case 'Agents': return routeAgents(to.conversation);
    case 'Search': return routeSearch(to.query);
    case 'Mail': {
      // A held link stays held: NAVIGATE_MAIL from history keeps Held.
      const otherList = state.view.tag === 'Mail' && state.view.filter !== to.filter;
      if (unresolvedLink() && !otherList && !hash) return failDeepLink();
      if (addressOf(state) !== mailAddress(to.filter)) dispatch({ type: 'NAVIGATE_MAIL', filter: to.filter, fromHistory: true });
      return;
    }
    default: if (unresolvedLink()) failDeepLink();
  }
}

function routeAgents(conversation) {
  dispatch({ type: 'OPEN_AGENTS', fromHistory: true });
  if (conversation !== state.agentsSelectedConversation) dispatch({ type: 'SELECT_AGENT_CONVERSATION', key: conversation, fromHistory: true });
}

function routeSearch(query) {
  const { lastSearch, view } = state;
  if (view.tag === 'Search' && view.query === query && view.phase !== 'Idle') return;
  const found = lastSearch?.query === query && lastSearch.phase === 'Ready';
  dispatch({ type: 'OPEN_SEARCH', query: found ? '' : query, fromHistory: true });
  if (query && !found) void runSearch(query);
}
window.addEventListener("hashchange", () => routeLocation());
window.addEventListener("popstate", () => routeLocation());
saveNavigationState();
// first-paint.js sends this for a notification click on the address that is open.
window.addEventListener("postbox-reopen", () => routeLocation({ force: true }));


// The reader's explicit catch-up ("1 new post", forum-reading.js).
function followLatest(stream) {
  if (stream === mountedDetail?.stream && postLink.tag === 'Linked') leavePost();
  if (stream === mountedDetail?.stream && readLimit === mountedDetail.threadId) readLimit = null;
  markVisibleDiscussionRead();
}

function markVisibleDiscussionRead() {
  if (state.view.tag === 'Agents') markSelectedConversationRead();
  if (mountedDetail && !readingHistory(mountedDetail.stream)) {
    const active = activeThreadOf(state);
    if (active?.id === mountedDetail.threadId) void markActiveThreadRead(active);
  }
}

// A tap, click or typing in the thread on screen chooses that thread (chosenThreadId).
// Scrolling alone does not.
for (const type of ['pointerdown', 'input']) {
  document.addEventListener(type, event => {
    if (!event.isTrusted || isSignedOut(state)) return;
    const shown = event.target instanceof Element && event.target.closest(
      '.thread-detail[data-thread-id], .agent-forum-head[data-thread-id], .agent-forum-stream[data-thread-id], ' +
      '.agent-forum-composer[data-thread-id]');
    const id = shown?.dataset.threadId;
    if (!id) return;
    // The reader acts on this thread, so the read limit of an ended post visit ends.
    if (readLimit === id) readLimit = null;
    // In the conversation header only the title and empty space choose; its controls
    // (Follow, the roster, links) keep their own meaning.
    if (shown.matches('.agent-forum-head') && event.target.closest('button, a, summary, details, select, input')) return;
    // An Agents conversation on screen without a selection (the default desktop
    // preview) is selected, also when its thread is already chosen.
    const conversation = state.view.tag === 'Agents' && !shown.matches('.thread-detail');
    if (conversation && state.agentsSelectedConversation !== 'thread:' + id &&
      (state.linkHold.tag === 'None' || state.linkHold.tag === 'Bound')) {
      // The conversation is on screen already, so this is no move.
      dispatch({ type: 'SELECT_AGENT_CONVERSATION', key: 'thread:' + id, sameEntry: true });
    } else if (!mayActOn(state, id)) {
      dispatch({ type: 'READER_CHOSE', id });
    }
  }, true);
}

// The stream that scrolled since the last rest, for the link to one of its posts.
let scrolledStream = null;
const readingRest = createScrollRest(() => {
  const stream = mountedDetail?.stream;
  if (postLink.tag === 'Linked' && scrolledStream === stream &&
      stream.scrollHeight - stream.clientHeight - stream.scrollTop <= 2) {
    const article = stream.querySelector('.linked-post');
    if (article && article.getBoundingClientRect().bottom <= stream.getBoundingClientRect().top) leavePost();
  }
  scrolledStream = null;
  resumeAtLatest(dom.detailPane);
  markVisibleDiscussionRead();
});
function noteReading({ target }) {
  if (target === mountedDetail?.stream) scrolledStream = target;
  readingRest.scrolled();
}
dom.detailPane.addEventListener('scroll', noteReading, { passive: true, capture: true });
guardScrollTaps(dom.listContent);
dom.listContent.addEventListener("scroll", scrollHeldRow, { passive: true });
attachPaneResizer();


document.querySelector('.mobile-brand').append(makeBrandMarkSvg(20));

// Keep the same navigation symbols in the sidebar and touch bar.
for (const [tab, button] of [["mail", dom.mailNavBtn], ["agents", dom.agentsNavBtn], ["channels", document.getElementById("nav-channels-link")], ["settings", dom.settingsNavBtn]]) {
  const icon = dom.mobileTabBar.querySelector('[data-mobile-tab="' + tab + '"] svg').cloneNode(true);
  icon.setAttribute("aria-hidden", "true");
  button.prepend(icon);
}

applyThemeAttribute();
applyListWidthStyle();
if (pendingDeepLink || postLink.tag !== 'Idle') dispatch({ type: 'LINK_STARTED' });
else render();
// A direct attachment link does not depend on the first page of thread summaries.
if (pendingDeepLink && pendingDeepLink.kind !== 'thread') void applyPendingDeepLink();
// A reload of Settings, Agents or Search stays there.
else if (!pendingDeepLink && postLink.tag === 'Idle' && ['Settings', 'Agents', 'Search', 'Library'].includes(viewOfAddress(window.location.hash)?.tag)) routeAddress();
void refreshThreads().finally(revealWorkspace);
reconnectEvents();
