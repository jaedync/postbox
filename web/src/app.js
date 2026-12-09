// Postbox Web PWA application bootstrap, split-pane workspace, and reactive view renderer.

import {
  createApiClient,
  hunkStateFromAction,
  loadStoredToken,
  normalizeArtifact,
  saveStoredToken,
} from "./api.js";
import {
  buildReactionBar,
  closeActiveReactionPicker,
  isSuppressedAuditEvent,
  normalizeActivityPayload,
  renderAgentsWorkspace,
  tagProfileTrigger,
} from "./agents-view.js";
import { createAvatarNode } from "./avatars.js";
import { createCalmController } from "./calm.js";
import { animateEnter, animateRowExit, playDitherSend } from "./motion.js";
import { createPaletteController } from "./palette.js";
import { createProfilePopoverController } from "./profile-popover.js";
import {
  renderDashboardArtifact,
  renderDiffArtifact,
  renderFormArtifact,
  renderGalleryArtifact,
  renderMarkdownArtifact,
  renderMarkdownFragment,
} from "./renderers.js";
import {
  AFTER_SEND_LATE_MS,
  AFTER_SEND_SCROLL_SLACK_PX,
  AFTER_SEND_WAIT_MS,
  DEFAULT_LIST_WIDTH,
  MAIL_FILTERS,
  MAX_LIST_WIDTH,
  MIN_LIST_WIDTH,
  THEMES,
  activeMailFilter,
  activeThreadOf,
  clampListWidth,
  createInitialState,
  formatDeliveryStatus,
  heldThreadId,
  mailFilterCounts,
  mailFilterOfThread,
  mapKeyToAction,
  reduce,
  syncDisplayOf,
  visibleThreads,
} from "./state.js";
import { createKeyGuard, guardScrollTaps } from "./tap-guard.js";
import {
  BUILTIN_THEMES,
  BUILTIN_THEME_LICENSES,
  applyThemeTokens,
  loadCustomTheme,
  parseTerminalThemeText,
  resolveActiveTheme,
  saveCustomTheme,
} from "./themes.js";
import { createUiVersionController, hasUnsavedFormDraft } from "./ui-version.js";

const THEME_STORAGE_KEY = "postbox_theme";
const THEME_PRESET_STORAGE_KEY = "postbox_theme_preset";
const LIST_WIDTH_STORAGE_KEY = "postbox_list_width";
const WIDE_BREAKPOINT = 1024;
const RESIZE_KEY_STEP = 24;

const MAIL_FILTER_LABELS = {
  inbox: "Inbox",
  snoozed: "Snoozed",
  all: "All",
  trash: "Trash",
};

const EMPTY_FILTER_MESSAGES = {
  inbox: "Inbox is clear.",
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

function writeStoredTheme(theme) {
  try {
    window.localStorage.setItem(THEME_STORAGE_KEY, theme);
  } catch {
    // Ignore storage errors.
  }
}

function readStoredThemePreset() {
  try {
    const val = window.localStorage.getItem(THEME_PRESET_STORAGE_KEY);
    return typeof val === "string" && val.trim().length > 0 ? val.trim() : "warm-paper";
  } catch {
    return "warm-paper";
  }
}

function writeStoredThemePreset(presetId) {
  try {
    window.localStorage.setItem(THEME_PRESET_STORAGE_KEY, presetId);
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

const uiVersion = createUiVersionController({
  demoMode,
  hasDraft: () => state.composerOpen || hasUnsavedFormDraft(document),
  onUpdatePending: () => {
    dispatch({
      type: "NOTICE_INFO",
      text: "A newer Postbox UI is ready.",
      undo: { kind: "reload_ui" },
    });
  },
});

const api = createApiClient({
  demoMode,
  onServerUiVersion: (ver) => uiVersion.observeServerVersion(ver),
});
const keyGuard = createKeyGuard();

let state = createInitialState({
  theme: readStoredTheme(),
  themePreset: readStoredThemePreset(),
  customTheme: loadCustomTheme(),
  listWidth: readStoredListWidth(),
  demoMode,
});

const artifactLoadsInFlight = new Set();
const messagesLoadedFor = new Set();
const forumThreadLoadsInFlight = new Set();
let highlightAgentTimer = null;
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

function clearConsumedDeepLinkFromUrl() {
  try {
    const url = new URL(window.location.href);
    let changed = false;
    if (url.searchParams.has("artifact")) {
      url.searchParams.delete("artifact");
      changed = true;
    }
    if (/^#\/?(?:thread|artifact)\/[A-Za-z0-9_-]{1,128}$/.test(url.hash || "")) {
      url.hash = "";
      changed = true;
    }
    if (changed && window.history && typeof window.history.replaceState === "function") {
      const nextSearch = url.searchParams.toString();
      const nextUrl = `${url.pathname}${nextSearch ? `?${nextSearch}` : ""}${url.hash}`;
      window.history.replaceState(null, "", nextUrl);
    }
  } catch {
    // Ignore history restrictions in sandboxed or non-standard environments.
  }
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
  clearConsumedDeepLinkFromUrl();
  const filter = mailFilterOfThread(thread);
  dispatch({ type: "NAVIGATE_MAIL", filter });
  if (isWideViewport()) {
    dispatch({ type: "SELECT_THREAD", id: thread.id });
  } else {
    dispatch({ type: "OPEN_THREAD", id: thread.id });
  }
}
let pendingPurgeId = null;
let mintedSecret = null;
let lastDetailSig = null;
let lastRenderedDetailThreadId = null;
let afterSendTimer = null;
let afterSendScrollBaseline = null;
const formSubmitsInFlight = new Set();
let pendingSseRefresh = false;
let pendingSseNeedsActivity = false;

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

let mailSelectMode = false;
const readMarkedFor = new Set();

const dom = {
  sidebar: document.getElementById("sidebar"),
  sidebarFoot: document.getElementById("sidebar-foot"),
  backdrop: document.getElementById("drawer-backdrop"),
  mobileBackBtn: document.getElementById("mobile-back-btn"),
  menuBtn: document.getElementById("menu-btn"),
  drawerCloseBtn: document.getElementById("drawer-close-btn"),
  mailNavBtn: document.getElementById("nav-mail-btn"),
  mailNavBadge: document.getElementById("nav-mail-badge"),
  agentsNavBtn: document.getElementById("nav-agents-btn"),
  agentsNavBadge: document.getElementById("nav-agents-badge"),
  settingsNavBtn: document.getElementById("nav-settings-btn"),
  settingsDefaultPwDot: document.getElementById("settings-default-pw-dot"),
  newThreadBtn: document.getElementById("new-thread-btn"),
  headerPaletteBtn: document.getElementById("header-palette-btn"),
  headerSearchBtn: document.getElementById("header-search-btn"),
  syncBadge: document.getElementById("sync-status"),
  pageTitle: document.getElementById("page-title"),
  toZeroCounter: document.getElementById("to-zero-counter"),
  noticeBar: document.getElementById("notice-bar"),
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
  composerBackdrop: document.getElementById("new-thread-modal"),
  composerForm: document.getElementById("new-thread-form"),
  composerTitle: document.getElementById("new-thread-title"),
  composerRoute: document.getElementById("new-thread-route"),
  composerBody: document.getElementById("new-thread-body"),
  composerCloseBtn: document.getElementById("new-thread-close-btn"),
  composerCancelBtn: document.getElementById("new-thread-cancel-btn"),
  composerSubmitBtn: document.getElementById("new-thread-submit-btn"),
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
      presetId: "warm-paper",
      customScheme: null,
      systemPrefersDark: darkMedia.matches,
    });
    document.documentElement.dataset.theme = "system";
    applyThemeTokens(document.documentElement, resolved.compiled);
  }
  const metaTheme = document.querySelector('meta[name="theme-color"]');
  if (metaTheme) {
    metaTheme.setAttribute("content", resolved.compiled["--bg"]);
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
  demoMode,
  getToken: loadStoredToken,
});

const profilePopover = createProfilePopoverController({
  getPeerByHandle: (handle) =>
    (state.peers || []).find(
      (p) => p && (p.handle === handle || p.name === handle || p.address === handle),
    ) || null,
  getOwnerSummary: () => {
    const counts = mailFilterCounts(state.threads, state.trashedThreads);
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
  ownerBtn.setAttribute("aria-label", "Owner profile");
  row.append(ownerBtn);
  return ownerBtn;
}

function buildPaletteCommands() {
  const cmds = [
    {
      id: "act-new-thread",
      group: "Actions",
      title: "New thread",
      shortcut: "c",
      keywords: "compose create post topic",
      run: () => dispatch({ type: "COMPOSER_OPEN" }),
    },
  ];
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
      id: "act-search",
      group: "Actions",
      title: "Search",
      keywords: "find query threads artifacts",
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
      subtitle: state.theme === t ? "Active" : "",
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
      const filter = mailFilterOfThread(thread);
      dispatch({ type: "NAVIGATE_MAIL", filter });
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

function syncComposerModal() {
  if (!dom.composerBackdrop) return;
  const wasHidden = dom.composerBackdrop.hidden;
  dom.composerBackdrop.hidden = !state.composerOpen;
  if (state.composerOpen && wasHidden) {
    // Populate route select with live peers.
    const opts = [
      { value: "waiting_agent:any", label: "Assign to any available agent" },
      { value: "inbox:human", label: "Keep in Inbox" },
    ];
    for (const p of state.peers || []) {
      const handle = p.handle || p.name || p.address;
      opts.push({
        value: `waiting_agent:${p.address}`,
        label: `Assign to ${handle} (${p.status})`,
      });
    }
    dom.composerRoute.replaceChildren(
      ...opts.map((o) => {
        const opt = document.createElement("option");
        opt.value = o.value;
        opt.textContent = o.label;
        return opt;
      }),
    );
    dom.composerTitle.focus();
  }
}

function currentDetailScrollY() {
  return (dom.detailPane?.scrollTop || 0) + (window.scrollY || 0);
}

function clearAfterSendTimer() {
  if (afterSendTimer !== null) {
    window.clearTimeout(afterSendTimer);
    afterSendTimer = null;
  }
  afterSendScrollBaseline = null;
}

function stayOnForm(threadId) {
  if (state.afterSend.tag !== "Holding") return;
  if (threadId && state.afterSend.threadId !== threadId) return;
  clearAfterSendTimer();
  const targetId = state.afterSend.threadId;
  dispatch({ type: "AFTER_SEND_STAY", threadId: targetId });
  if (state.notice.tag === "Info" && state.notice.undo?.kind === "after_send_stay") {
    dispatch({ type: "NOTICE_INFO", text: "Answer sent." });
  }
}

function reopenSubmittedThread(threadId) {
  const thread = state.threads.find((t) => t.id === threadId);
  if (!thread) {
    dispatch({ type: "NOTICE_CLEAR" });
    return;
  }
  if (isWideViewport()) {
    const filter = mailFilterOfThread(thread);
    dispatch({ type: "NAVIGATE_MAIL", filter });
    dispatch({ type: "SELECT_THREAD", id: threadId });
  } else {
    dispatch({ type: "OPEN_THREAD", id: threadId });
  }
  dispatch({ type: "NOTICE_CLEAR" });
}

function scheduleAfterSendRelease(threadId, submittedAt) {
  clearAfterSendTimer();
  afterSendScrollBaseline = currentDetailScrollY();
  afterSendTimer = window.setTimeout(() => {
    afterSendTimer = null;
    if (state.afterSend.tag !== "Holding" || state.afterSend.threadId !== threadId) return;
    if (
      document.visibilityState === "hidden" ||
      Date.now() - submittedAt > AFTER_SEND_WAIT_MS + AFTER_SEND_LATE_MS
    ) {
      stayOnForm(threadId);
      return;
    }
    dispatch({ type: "AFTER_SEND_RELEASE", threadId });
    dispatch({
      type: "NOTICE_INFO",
      text: "Answer sent.",
      undo: { kind: "reopen_thread", threadId },
    });
  }, AFTER_SEND_WAIT_MS);
}

function deliverySigOf(delivery) {
  if (!delivery || typeof delivery !== "object") return "";
  return `${delivery.stage || ""}:${delivery.delivered_to_handle || ""}:${delivery.picked_up_by_handle || ""}:${delivery.handle || ""}`;
}

function artifactMetaSigOf(artifact) {
  if (!artifact || typeof artifact !== "object") return "";
  return `${artifact.id || ""}:${artifact.kind || ""}:${artifact.server_rev ?? ""}:${Boolean(artifact.conflict)}:${Boolean(artifact.submitFailed)}:${Boolean(artifact.reloaded)}:${artifact.submittedAt ?? ""}`;
}

function isFormInteractingInMain() {
  const activeEl = document.activeElement;
  if (activeEl instanceof Element && activeEl.closest(".artifact-form, .forum-composer")) {
    return true;
  }
  return hasUnsavedFormDraft(document);
}

function syncFormAfterSendDom() {
  const formEl = dom.mainContent?.querySelector(".artifact-form");
  if (!formEl) return;
  const statusEl = formEl.querySelector(".form-submit-status");
  if (statusEl && state.afterSend.tag === "Staying") {
    statusEl.dataset.afterSend = "staying";
  }
  const stayBtn = formEl.querySelector(".form-stay-btn");
  if (stayBtn && state.afterSend.tag !== "Holding") {
    stayBtn.remove();
  }
}

function syncThreadDeliveryDom(thread) {
  syncFormAfterSendDom();
  const detailEl = dom.mainContent?.querySelector(".thread-detail");
  if (!detailEl || !thread) return;

  const deliveryInfo = formatDeliveryStatus(thread.delivery);
  const phaseStrip = detailEl.querySelector(".forum-phase-strip");
  if (phaseStrip) {
    if (thread.record?.approval?.approved_by === "human") {
      let phaseTag = phaseStrip.querySelector(".phase-tag");
      if (!phaseTag) {
        phaseTag = el("span", "phase-tag phase-tag-ok", "Approved");
        phaseStrip.prepend(phaseTag);
      } else {
        phaseTag.className = "phase-tag phase-tag-ok";
        phaseTag.textContent = "Approved";
      }
    }
    if (deliveryInfo) {
      let pill = phaseStrip.querySelector(".delivery-pill");
      if (!pill) {
        pill = el("span", `delivery-pill delivery-pill-${deliveryInfo.tone}`, deliveryInfo.label);
        phaseStrip.append(pill);
      } else {
        pill.className = `delivery-pill delivery-pill-${deliveryInfo.tone}`;
        pill.textContent = deliveryInfo.label;
      }
      pill.dataset.deliveryStage = deliveryInfo.stage;
    }
  }

  const formEl = detailEl.querySelector(".artifact-form");
  if (!formEl || !deliveryInfo || deliveryInfo.stage === "waiting_human") return;

  let deliveryBar = formEl.querySelector(".form-delivery-bar");
  if (!deliveryBar) {
    deliveryBar = el("div", "form-delivery-bar");
    deliveryBar.append(el("span", `delivery-pill delivery-pill-${deliveryInfo.tone}`, deliveryInfo.label));
    formEl.prepend(deliveryBar);
  } else {
    const barPill = deliveryBar.querySelector(".delivery-pill");
    if (barPill) {
      barPill.className = `delivery-pill delivery-pill-${deliveryInfo.tone}`;
      barPill.textContent = deliveryInfo.label;
    }
  }
  deliveryBar.dataset.deliveryStage = deliveryInfo.stage;

  const statusEl = formEl.querySelector(".form-submit-status");
  if (statusEl) {
    let statusPill = statusEl.querySelector(".form-submit-delivery");
    if (!statusPill) {
      statusPill = el(
        "span",
        `delivery-pill delivery-pill-${deliveryInfo.tone} form-submit-delivery`,
        deliveryInfo.label,
      );
      statusEl.append(statusPill);
    } else {
      statusPill.className = `delivery-pill delivery-pill-${deliveryInfo.tone} form-submit-delivery`;
      statusPill.textContent = deliveryInfo.label;
    }
    statusPill.dataset.deliveryStage = deliveryInfo.stage;
  }
}

function dispatch(action) {
  const prev = state;
  state = reduce(state, action);

  if (prev.afterSend.tag === "Holding" && state.afterSend.tag !== "Holding") {
    clearAfterSendTimer();
    if (state.notice.tag === "Info" && state.notice.undo?.kind === "after_send_stay") {
      state =
        state.afterSend.tag === "Staying"
          ? reduce(state, { type: "NOTICE_INFO", text: "Answer sent." })
          : reduce(state, { type: "NOTICE_CLEAR" });
    }
  }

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
  if (prev.view.tag !== state.view.tag || prev.lastMailFilter !== state.lastMailFilter) {
    pendingPurgeId = null;
    mailSelectMode = false;
    closeActiveReactionPicker();
    profilePopover.close();
  }
  if (action.type === "BULK_CLEAR") {
    mailSelectMode = false;
  }
  if (action.type === "CLOSE_OR_BACK" && prev.selectedIds.length > 0 && state.selectedIds.length === 0) {
    mailSelectMode = false;
  }

  if (state.palette.tag === "Open" && !palette.isOpen()) {
    palette.open();
  } else if (state.palette.tag === "Closed" && palette.isOpen()) {
    palette.close();
  }

  syncComposerModal();
  render();
  syncCalm();

  if (state.afterSend.tag === "Holding" && prev.afterSend !== state.afterSend) {
    scheduleAfterSendRelease(state.afterSend.threadId, state.afterSend.submittedAt);
  }

  if (state.view.tag === "Settings" && prev.view.tag !== "Settings") {
    void loadAdminConsoleData();
  }
  if (state.view.tag === "Agents" && prev.view.tag !== "Agents") {
    void refreshActivity();
    void refreshPeers();
  }

  const active = activeThreadOf(state);
  if (active && (state.view.tag === "Thread" || (state.view.tag === "Mail" && isWideViewport()))) {
    void ensureThreadArtifact(active.id);
    void markActiveThreadRead(active);
  }
}

function syncCalm() {
  const counts = mailFilterCounts(state.threads, state.trashedThreads);
  const filter = activeMailFilter(state);
  const hasHeldThread = Boolean(heldThreadId(state) && activeThreadOf(state));
  const shouldShow =
    (state.view.tag === "Mail" || (isWideViewport() && state.view.tag === "Thread")) &&
    filter === "inbox" &&
    counts.inbox === 0 &&
    !hasHeldThread &&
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

async function markActiveThreadRead(thread) {
  if (!thread || thread.trashed_at != null) return;
  const msgs = Array.isArray(thread.messages) ? thread.messages : [];
  const lastId = msgs.length > 0 ? msgs[msgs.length - 1].id : null;
  const key = `${thread.id}:${lastId || "empty"}`;
  if (!thread.unread_for_human && readMarkedFor.has(key)) return;
  readMarkedFor.add(key);
  try {
    const res = await api.markThreadRead(thread.id, lastId);
    const latest = state.threads.find((t) => t.id === thread.id);
    if (!latest) return;
    if (latest.unread_for_human || (Array.isArray(res?.reads) && res.reads.length > 0)) {
      dispatch({
        type: "THREAD_UPSERT",
        thread: {
          ...latest,
          unread_for_human: false,
          reads: Array.isArray(res?.reads) ? res.reads : latest.reads,
        },
      });
    }
  } catch {
    // Non-fatal if server version lacks read receipts.
  }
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
    const timelinePromise = needsMessages
      ? api
          .getThreadTimeline(threadId)
          .then((tl) => {
            messagesLoadedFor.add(threadId);
            return tl;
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

    const timeline = await timelinePromise;
    const latest =
      state.threads.find((t) => t.id === threadId) ||
      state.trashedThreads.find((t) => t.id === threadId) ||
      current;
    const hydratedMessages = Array.isArray(timeline?.messages) ? timeline.messages : null;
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
    const artifactChanged = Boolean(needsArtifact && loaded);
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
    dispatch({ type: "NOTICE_ERROR", text: err?.message || "Failed to load thread details." });
  } finally {
    artifactLoadsInFlight.delete(threadId);
  }
}

async function runThreadCommand(threadId, action) {
  try {
    const res = await api.sendCommand(threadId, action);
    if (action === "snooze") {
      const rowEl = dom.listContent?.querySelector(`.thread-row[data-thread-id="${CSS.escape(threadId)}"]`);
      if (rowEl) {
        await animateRowExit(rowEl, { direction: "right", durationMs: 200 });
      }
    }
    const nextState =
      res?.next?.state || { phase: action === "snooze" ? "snoozed" : "working" };
    dispatch({
      type: "THREAD_PHASE_CHANGED",
      id: threadId,
      state: nextState,
      approval: res?.next?.approval,
    });
    if (state.view.tag === "Thread" && state.view.id === threadId && action === "snooze") {
      dispatch({ type: "CLOSE_OR_BACK" });
    }
    const counts = mailFilterCounts(state.threads, state.trashedThreads);
    if (state.view.tag === "Mail" && state.view.filter === "inbox" && counts.inbox === 0) {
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
        res?.next?.state || { phase: action === "snooze" ? "snoozed" : "working" };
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
    const verb = action === "snooze" ? "Snoozed" : "Updated";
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
      if (targets.length === 1) {
        const rowEl = dom.listContent?.querySelector(`.thread-row[data-thread-id="${CSS.escape(id)}"]`);
        if (rowEl) {
          await animateRowExit(rowEl, { direction: "left", durationMs: 200 });
        }
      }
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

async function refreshPeers() {
  try {
    const peers = await api.listPeers();
    dispatch({ type: "PEERS_LOADED", peers });
  } catch {
    // Non-fatal if peers endpoint is unavailable.
  }
}

async function refreshViewer() {
  try {
    const viewer = await api.getMe();
    if (viewer) dispatch({ type: "VIEWER_LOADED", viewer });
  } catch {
    // Non-fatal on older servers.
  }
}

async function refreshPasswordStatus() {
  try {
    const status = await api.getPasswordStatus();
    if (status && typeof status.is_default_password === "boolean") {
      dispatch({ type: "PASSWORD_STATUS_UPDATED", isDefaultPassword: status.is_default_password });
    }
  } catch {
    // Non-fatal on older servers lacking password auth.
  }
}

async function refreshActivity() {
  try {
    const raw = await api.getActivity();
    if (!raw) return;
    const normalized = normalizeActivityPayload(raw, state.peers);
    if (Array.isArray(raw?.peers) && normalized.peers.length > 0) {
      dispatch({ type: "PEERS_LOADED", peers: normalized.peers });
    }
    dispatch({ type: "ACTIVITY_LOADED", activity: normalized.items });
  } catch {
    // Non-fatal if activity endpoint is unavailable.
  }
}

async function refreshThreads() {
  try {
    const threads = await api.listThreads();
    if (formSubmitsInFlight.size > 0) {
      pendingSseRefresh = true;
      return;
    }
    messagesLoadedFor.clear();
    dispatch({ type: "THREADS_LOADED", threads });
    // If HTTP succeeded while the sync indicator was Offline/Error/Reconnecting, heal it immediately.
    if (
      state.sync.tag === "Offline" ||
      state.sync.tag === "Error" ||
      state.sync.tag === "Reconnecting"
    ) {
      if (typeof unsubscribeEvents?.isOpen === "function" && unsubscribeEvents.isOpen()) {
        dispatch({ type: "SYNC_LIVE", cursor: state.sync.cursor || 1 });
      } else if (typeof unsubscribeEvents?.retryNow === "function") {
        unsubscribeEvents.retryNow();
      } else {
        reconnectEvents();
      }
    }
    void refreshTrash();
    void refreshPeers();
    void refreshViewer();
    void refreshPasswordStatus();
    void refreshActivity();
    void applyPendingDeepLink();
  } catch (err) {
    if (err?.status === 401 || err?.status === 403) {
      dispatch({ type: "SYNC_AUTH_REQUIRED" });
    } else if (typeof unsubscribeEvents?.isOpen === "function" && unsubscribeEvents.isOpen()) {
      // Keep the healthy SSE stream intact; surface a clickable sync error without triggering a reconnect loop.
      dispatch({ type: "SYNC_ERROR", error: err?.message || "Failed to load threads" });
    } else if (state.sync.tag !== "Reconnecting" && state.sync.tag !== "Connecting") {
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

let sseRefreshTimer = null;
let sseRefreshNeedsActivity = false;

function scheduleSseRefresh(needsActivity) {
  if (needsActivity) sseRefreshNeedsActivity = true;
  if (formSubmitsInFlight.size > 0) {
    pendingSseRefresh = true;
    if (needsActivity) pendingSseNeedsActivity = true;
    return;
  }
  if (sseRefreshTimer !== null) return;
  sseRefreshTimer = window.setTimeout(() => {
    sseRefreshTimer = null;
    if (formSubmitsInFlight.size > 0) {
      pendingSseRefresh = true;
      if (sseRefreshNeedsActivity) pendingSseNeedsActivity = true;
      sseRefreshNeedsActivity = false;
      return;
    }
    const includeActivity = sseRefreshNeedsActivity;
    sseRefreshNeedsActivity = false;
    void refreshThreads();
    if (includeActivity || state.view.tag === "Agents") {
      void refreshActivity();
    }
  }, 120);
}

let offlineVersionCheckTimer = null;

function reconnectEvents() {
  if (typeof unsubscribeEvents === "function") {
    unsubscribeEvents();
    unsubscribeEvents = null;
  }
  unsubscribeEvents = api.subscribeEvents({
    onConnecting: () => dispatch({ type: "SYNC_CONNECTING" }),
    onReconnecting: () => dispatch({ type: "SYNC_RECONNECTING" }),
    onLive: (cursor, meta) => {
      if (offlineVersionCheckTimer !== null) {
        window.clearTimeout(offlineVersionCheckTimer);
        offlineVersionCheckTimer = null;
      }
      dispatch({ type: "SYNC_LIVE", cursor });
      if (meta?.reconnected && !demoMode) {
        void refreshThreads();
        void refreshPeers();
        void uiVersion.checkServerVersionNow();
      }
    },
    onAuthRequired: () => dispatch({ type: "SYNC_AUTH_REQUIRED" }),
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
      if ((eventName === "thread_read" || eventName === "thread_reply") && !isFormInteractingInMain()) {
        lastDetailSig = null;
      }
      if (eventName === "peer_updated" || eventName === "peer_activity") {
        void refreshPeers();
      }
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
        eventName === "peer_activity" ||
        eventName === "peer_message" ||
        eventName === "peer_updated" ||
        eventName === "ask_replied" ||
        eventName === "form_answered" ||
        eventName === "delivery_updated" ||
        eventName === "thread_updated";
      scheduleSseRefresh(needsActivity);
    },
  });
}

function renderSidebar() {
  const counts = mailFilterCounts(state.threads, state.trashedThreads);
  const mailActive = state.view.tag === "Mail" || state.view.tag === "Thread";
  if (dom.mailNavBtn) {
    dom.mailNavBtn.classList.toggle("is-active", mailActive);
    dom.mailNavBtn.setAttribute("aria-current", mailActive ? "page" : "false");
  }
  if (dom.mailNavBadge) {
    if (counts.inbox > 0) {
      dom.mailNavBadge.hidden = false;
      dom.mailNavBadge.textContent = String(counts.inbox);
    } else {
      dom.mailNavBadge.hidden = true;
      dom.mailNavBadge.textContent = "";
    }
  }

  const onlinePeers = (state.peers || []).filter((p) => p.status === "online").length;
  const agentsActive = state.view.tag === "Agents";
  if (dom.agentsNavBtn) {
    dom.agentsNavBtn.classList.toggle("is-active", agentsActive);
    dom.agentsNavBtn.setAttribute("aria-current", agentsActive ? "page" : "false");
  }
  if (dom.agentsNavBadge) {
    if (onlinePeers > 0) {
      dom.agentsNavBadge.hidden = false;
      dom.agentsNavBadge.replaceChildren(el("span", "nav-count", String(onlinePeers)));
    } else {
      dom.agentsNavBadge.hidden = true;
      dom.agentsNavBadge.replaceChildren();
    }
  }

  const settingsActive = state.view.tag === "Settings";
  dom.settingsNavBtn.classList.toggle("is-active", settingsActive);
  dom.settingsNavBtn.setAttribute("aria-current", settingsActive ? "page" : "false");
  if (dom.settingsDefaultPwDot) {
    dom.settingsDefaultPwDot.hidden = !state.isDefaultPassword;
  }

  const ownerBtn = ensureSidebarOwnerButton();
  if (ownerBtn) {
    const ownerHandle = state.viewer?.handle || "owner";
    tagProfileTrigger(ownerBtn, ownerHandle, "human");
    ownerBtn.setAttribute("aria-label", `${ownerHandle} profile`);
    if (ownerBtn.dataset.renderedHandle !== ownerHandle) {
      ownerBtn.dataset.renderedHandle = ownerHandle;
      ownerBtn.replaceChildren(createAvatarNode(ownerHandle, "human", 24));
    }
  }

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

function renderMailFilterBar() {
  if (!dom.mailFilterBar) return;
  const show =
    state.sync.tag !== "AuthRequired" &&
    (state.view.tag === "Mail" || (state.view.tag === "Thread" && isWideViewport()));
  dom.mailFilterBar.hidden = !show;
  if (!show) {
    dom.mailFilterBar.replaceChildren();
    return;
  }

  const counts = mailFilterCounts(state.threads, state.trashedThreads);
  const current = activeMailFilter(state);
  const list = visibleThreads(state);
  const isSelecting = current !== "trash" && (state.selectedIds.length > 0 || mailSelectMode);
  const pills = MAIL_FILTERS.map((filter) => {
    const active = current === filter;
    const count = counts[filter] || 0;
    const btn = el("button", `mail-filter-pill ${active ? "is-active" : ""}`);
    btn.type = "button";
    btn.dataset.mailFilter = filter;
    btn.setAttribute("role", "tab");
    btn.setAttribute("aria-selected", active ? "true" : "false");
    btn.append(el("span", "mail-filter-label", MAIL_FILTER_LABELS[filter]));
    if (count > 0) {
      btn.append(el("span", "mail-filter-count", String(count)));
    }
    btn.addEventListener("click", () => dispatch({ type: "NAVIGATE_MAIL", filter }));
    return btn;
  });

  if (current !== "trash" && list.length > 0) {
    const selectToggle = el(
      "button",
      `btn btn-quiet mail-select-toggle-btn ${isSelecting ? "is-active" : ""}`,
      isSelecting ? "Done" : "Select",
    );
    selectToggle.type = "button";
    selectToggle.setAttribute("aria-pressed", isSelecting ? "true" : "false");
    selectToggle.addEventListener("click", () => {
      if (isSelecting) {
        mailSelectMode = false;
        dispatch({ type: "BULK_CLEAR" });
      } else {
        mailSelectMode = true;
        render();
      }
    });
    pills.push(selectToggle);
  }
  dom.mailFilterBar.replaceChildren(...pills);
}

function renderHeader() {
  const filter = activeMailFilter(state);
  const mobileThread = state.view.tag === "Thread" && !isWideViewport();
  const authGate = state.sync.tag === "AuthRequired" && state.view.tag !== "Settings";

  if (dom.mobileBackBtn) {
    dom.mobileBackBtn.hidden = !mobileThread;
  }
  if (dom.menuBtn) {
    dom.menuBtn.hidden = mobileThread || authGate;
  }
  if (dom.newThreadBtn) {
    dom.newThreadBtn.hidden = mobileThread || authGate;
  }
  if (dom.headerPaletteBtn) {
    dom.headerPaletteBtn.hidden = authGate;
  }
  if (dom.headerSearchBtn) {
    dom.headerSearchBtn.hidden = authGate;
  }

  dom.toZeroCounter.hidden = true;
  if (authGate) {
    dom.pageTitle.textContent = "Sign in";
  } else if (state.view.tag === "Mail" || (state.view.tag === "Thread" && isWideViewport())) {
    dom.pageTitle.textContent = "Mail";
  } else if (state.view.tag === "Thread") {
    dom.pageTitle.textContent = MAIL_FILTER_LABELS[filter] || "Mail";
  } else if (state.view.tag === "Agents") {
    dom.pageTitle.textContent = "Agents";
  } else if (state.view.tag === "Search") {
    dom.pageTitle.textContent = "Search";
  } else if (state.view.tag === "Settings") {
    dom.pageTitle.textContent = "Settings";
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
    } else if (
      state.notice.tag === "Info" &&
      state.notice.undo?.kind === "after_send_stay" &&
      state.afterSend.tag === "Holding"
    ) {
      const targetId = state.notice.undo.threadId;
      const stayBtn = el("button", "btn btn-secondary notice-undo-btn notice-stay-btn", "Stay");
      stayBtn.type = "button";
      stayBtn.addEventListener("click", () => stayOnForm(targetId));
      actions.append(stayBtn);
    } else if (state.notice.tag === "Info" && state.notice.undo?.kind === "reopen_thread") {
      const targetId = state.notice.undo.threadId;
      const backBtn = el("button", "btn btn-secondary notice-undo-btn notice-back-btn", "Back");
      backBtn.type = "button";
      backBtn.addEventListener("click", () => reopenSubmittedThread(targetId));
      actions.append(backBtn);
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
    dom.noticeBar.replaceChildren(el("span", null, state.notice.text), actions);
  }
}

function renderBulkBar(bucket) {
  const isSelecting = bucket !== "trash" && (state.selectedIds.length > 0 || mailSelectMode);
  if (!isSelecting) {
    dom.bulkBar.hidden = true;
    dom.bulkBar.replaceChildren();
    return;
  }

  dom.bulkBar.hidden = false;
  const hasSelection = state.selectedIds.length > 0;
  const count = el(
    "span",
    "bulk-count",
    hasSelection ? `${state.selectedIds.length} selected` : "Select threads",
  );
  const actions = el("div", "bulk-actions");
  const ids = [...state.selectedIds];

  const makeBtn = (label, cls, onClick) => {
    const b = el("button", `btn ${cls}`, label);
    b.type = "button";
    b.addEventListener("click", onClick);
    return b;
  };

  const allVisible = visibleThreads(state);
  const allSelected = allVisible.length > 0 && state.selectedIds.length >= allVisible.length;

  if (hasSelection) {
    actions.append(
      makeBtn("Snooze", "btn-secondary", () => void runBulkCommand(ids, "snooze")),
      makeBtn("Trash", "btn-danger", () => void runBulkCommand(ids, "trash")),
      ...(allSelected ? [] : [makeBtn("Select all", "btn-quiet", () => dispatch({ type: "BULK_SELECT_ALL" }))]),
      makeBtn("Clear", "btn-quiet", () => {
        mailSelectMode = false;
        dispatch({ type: "BULK_CLEAR" });
      }),
    );
  } else {
    actions.append(
      ...(allSelected ? [] : [makeBtn("Select all", "btn-quiet", () => dispatch({ type: "BULK_SELECT_ALL" }))]),
      makeBtn("Done", "btn-quiet", () => {
        mailSelectMode = false;
        render();
      }),
    );
  }

  dom.bulkBar.replaceChildren(count, actions);
}

function renderThreadList(filter) {
  const list = visibleThreads(state);
  renderBulkBar(filter);

  if (list.length === 0) {
    const empty = el("div", "empty-state");
    empty.append(el("p", null, EMPTY_FILTER_MESSAGES[filter] || "No threads here."));
    dom.listContent.replaceChildren(empty);
    return;
  }

  const active = activeThreadOf(state);
  const checkedSet = new Set(state.selectedIds);
  const isSelecting = filter !== "trash" && (state.selectedIds.length > 0 || mailSelectMode);
  const ul = el("ul", `thread-list ${isSelecting ? "is-selecting" : ""}`);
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

    if (isSelecting) {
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
    const ageWrap = el("div", "thread-age-wrap");
    if (thread.unread_for_human && filter !== "trash") {
      const dot = el("span", "unread-dot");
      dot.setAttribute("aria-label", "Unread");
      ageWrap.append(dot);
    }
    ageWrap.append(el("span", "meta-text", formatAge(filter === "trash" ? thread.trashed_at : thread.updated_at)));
    top.append(el("span", "thread-title", thread.title), ageWrap);

    const meta = el("div", "thread-row-meta");
    if (filter === "trash") {
      meta.append(el("span", "meta-status meta-status-danger", formatPurgeCountdown(thread.purge_at)));
    } else {
      const deliveryInfo = formatDeliveryStatus(thread.delivery);
      if (deliveryInfo) {
        const cls =
          deliveryInfo.stage === "waiting_human"
            ? "meta-status meta-status-approval"
            : `meta-status delivery-row-status delivery-row-${deliveryInfo.tone}`;
        meta.append(el("span", cls, deliveryInfo.label));
      } else if (thread.record?.approval?.pending) {
        meta.append(el("span", "meta-status meta-status-approval", "Needs approval"));
      } else if (thread.record?.state?.phase === "waiting_agent") {
        const tgt = thread.record.state.target;
        const tgtLabel = typeof tgt === "string" ? tgt : tgt?.agent || "any agent";
        meta.append(el("span", "meta-status meta-status-agent", `Waiting: ${tgtLabel}`));
      }
      const ownerLabel = thread.owner_handle || thread.record?.state?.owner;
      if (ownerLabel) {
        meta.append(el("span", "meta-status meta-status-agent", ownerLabel));
      }
      const msgCount = thread.message_count ?? (thread.messages?.length || 0);
      if (msgCount > 0) {
        meta.append(el("span", "meta-text", `${msgCount} ${msgCount === 1 ? "post" : "posts"}`));
      }
    }

    mainBtn.append(top);
    if (meta.childNodes.length > 0) mainBtn.append(meta);
    const previewText = thread.summary || thread.last_message_preview;
    if (previewText) {
      mainBtn.append(el("p", "thread-summary", previewText));
    }
    topWrap.append(mainBtn);
    li.append(topWrap);

    if (filter === "trash") {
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
    const formAfterSend = heldThreadId(state) === thread.id ? state.afterSend : { tag: "Idle" };
    return renderFormArtifact(art, {
      delivery: thread.delivery || null,
      hideWaitingHumanPill: true,
      afterSend: formAfterSend,
      onStay: () => stayOnForm(thread.id),
      onSubmit: async (payload) => {
        if (state.afterSend.tag === "Holding" && state.afterSend.threadId === thread.id) {
          stayOnForm(thread.id);
        }
        formSubmitsInFlight.add(thread.id);
        try {
          const submitPayload = {
            ...payload,
            artifact_rev: payload.artifact_rev ?? artifactRev,
          };
          const result = await api.submitArtifactAnswers(artifactId, submitPayload);
          formSubmitsInFlight.delete(thread.id);
          if (result.conflict) {
            const latest = state.threads.find((t) => t.id === thread.id) || thread;
            lastDetailSig = null;
            dispatch({
              type: "THREAD_UPSERT",
              thread: {
                ...latest,
                artifact: {
                  ...(latest.artifact || art),
                  conflict: { server_rev: result.server_rev },
                  submitFailed: false,
                  reloaded: false,
                },
              },
            });
            dispatch({
              type: "NOTICE_ERROR",
              text: "This form changed before you submitted. Review the updated version and submit again.",
            });
            if (pendingSseRefresh && formSubmitsInFlight.size === 0) {
              const incAct = pendingSseNeedsActivity;
              pendingSseRefresh = false;
              pendingSseNeedsActivity = false;
              scheduleSseRefresh(incAct);
            }
            return;
          }

          const shouldHold =
            (state.view.tag === "Mail" &&
              state.view.filter === "inbox" &&
              activeThreadOf(state)?.id === thread.id) ||
            (state.view.tag === "Thread" &&
              state.view.id === thread.id &&
              state.lastMailFilter === "inbox");
          const submittedMs = Date.now();
          const submittedAt = result.answer?.created_at ?? Math.floor(submittedMs / 1000);
          const latestBeforeRefresh = state.threads.find((t) => t.id === thread.id) || result.thread || thread;
          const nextDelivery =
            result.delivery ??
            result.thread?.delivery ??
            latestBeforeRefresh.delivery ?? {
              stage: "sent",
              artifact_id: artifactId,
              updated_at: submittedAt,
            };
          const immediateArtifact = {
            ...(latestBeforeRefresh.artifact || art),
            server_rev: result.server_rev ?? latestBeforeRefresh.artifact?.server_rev ?? art.server_rev,
            answers: { ...payload.answers },
            submittedAt,
            conflict: null,
            submitFailed: false,
            reloaded: false,
          };

          if (shouldHold) {
            dispatch({ type: "AFTER_SEND_HOLD", threadId: thread.id, submittedAt: submittedMs });
            dispatch({
              type: "NOTICE_INFO",
              text: "Answer sent.",
              undo: { kind: "after_send_stay", threadId: thread.id },
            });
          } else {
            dispatch({ type: "NOTICE_INFO", text: "Answer sent." });
          }

          lastDetailSig = null;
          dispatch({
            type: "THREAD_UPSERT",
            thread: {
              ...latestBeforeRefresh,
              ...(result.thread || {}),
              delivery: nextDelivery,
              artifact_id: artifactId,
              artifact: immediateArtifact,
            },
          });

          pendingSseRefresh = false;
          pendingSseNeedsActivity = false;
          const [freshArtifact] = await Promise.all([
            loadNormalizedArtifact(artifactId).catch(() => null),
            refreshThreads(),
          ]);

          if (freshArtifact) {
            const latest = state.threads.find((t) => t.id === thread.id);
            if (latest) {
              const mergedDelivery =
                latest.delivery && latest.delivery.stage !== "waiting_human"
                  ? latest.delivery
                  : nextDelivery;
              dispatch({
                type: "THREAD_UPSERT",
                thread: {
                  ...latest,
                  delivery: mergedDelivery,
                  artifact_id: artifactId,
                  artifact: {
                    ...freshArtifact,
                    submittedAt,
                    conflict: null,
                    submitFailed: false,
                    reloaded: false,
                  },
                },
              });
            }
          }
          uiVersion.flushPendingIfIdle();
        } catch (err) {
          formSubmitsInFlight.delete(thread.id);
          const latest = state.threads.find((t) => t.id === thread.id);
          if (latest && (heldThreadId(state) === thread.id || latest.artifact?.submittedAt)) {
            lastDetailSig = null;
            dispatch({
              type: "THREAD_UPSERT",
              thread: {
                ...latest,
                artifact: { ...(latest.artifact || art), submitFailed: true },
              },
            });
          }
          dispatch({ type: "NOTICE_ERROR", text: err?.message || "Form submission failed." });
          if (pendingSseRefresh && formSubmitsInFlight.size === 0) {
            const incAct = pendingSseNeedsActivity;
            pendingSseRefresh = false;
            pendingSseNeedsActivity = false;
            scheduleSseRefresh(incAct);
          }
        } finally {
          formSubmitsInFlight.delete(thread.id);
        }
      },
      onReload: async () => {
        const reloadId = thread.artifact_id || thread.artifact?.id;
        if (!reloadId) return;
        try {
          const fresh = await loadNormalizedArtifact(reloadId);
          if (fresh) {
            const latest = state.threads.find((t) => t.id === thread.id) || thread;
            lastDetailSig = null;
            dispatch({
              type: "THREAD_UPSERT",
              thread: {
                ...latest,
                artifact_id: reloadId,
                artifact: { ...fresh, conflict: null, submitFailed: false, reloaded: true },
              },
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
    switch (parsed.cmd) {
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
  } catch {
    // Keep fallback verb.
  }
  return [actorNode, document.createTextNode(` ${verb}`)];
}

function renderThreadDetailIntoMain(thread, { showBackButton }) {
  if (!thread) {
    if (showBackButton) {
      const missing = el("div", "empty-state");
      const back = el("button", "btn btn-secondary", "Back to Mail");
      back.type = "button";
      back.addEventListener("click", () => dispatch({ type: "CLOSE_OR_BACK" }));
      missing.append(back);
      dom.mainContent.replaceChildren(missing);
    } else {
      dom.mainContent.replaceChildren();
    }
    return;
  }

  const wrap = el("div", "thread-detail");
  const isTrashed = thread.trashed_at != null;

  // Forum Header
  const header = el("header", "forum-header");
  const toolbar = el("div", "thread-toolbar");
  toolbar.append(el("h2", "thread-detail-title", thread.title));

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

    const trashBtn = el("button", "btn btn-quiet thread-trash-btn", "Trash");
    trashBtn.type = "button";
    trashBtn.addEventListener("click", () => void runTrashThreads([thread.id]));

    cmdGroup.append(snoozeBtn, trashBtn);
  }
  toolbar.append(cmdGroup);
  header.append(toolbar);

  // Forum Phase & Participant Strip
  const metaRow = el("div", "forum-header-meta");
  const phaseStrip = el("div", "forum-phase-strip");
  const phase = thread.record?.state?.phase || "inbox";
  if (isTrashed) {
    phaseStrip.append(el("span", "phase-tag phase-tag-danger", formatPurgeCountdown(thread.purge_at)));
  } else {
    const deliveryInfo = formatDeliveryStatus(thread.delivery);
    if (thread.record?.approval?.approved_by === "human") {
      phaseStrip.append(el("span", "phase-tag phase-tag-ok", "Approved"));
    } else if (thread.record?.approval?.pending && deliveryInfo?.stage !== "waiting_human") {
      phaseStrip.append(el("span", "phase-tag phase-tag-human", "Approval required"));
    } else if (phase === "inbox" && deliveryInfo?.stage !== "waiting_human") {
      phaseStrip.append(el("span", "phase-tag phase-tag-human", "Inbox"));
    } else if (phase === "working") {
      const ownerLabel = thread.owner_handle || thread.record?.state?.owner || "agent";
      phaseStrip.append(el("span", "phase-tag phase-tag-agent", `Working: ${ownerLabel}`));
    } else if (phase === "waiting_agent") {
      const tgt = thread.record?.state?.target;
      const tgtLabel = typeof tgt === "string" ? tgt : tgt?.agent || "any agent";
      phaseStrip.append(el("span", "phase-tag phase-tag-agent", `Waiting: ${tgtLabel}`));
    } else if (phase === "snoozed") {
      phaseStrip.append(el("span", "phase-tag", "Snoozed"));
    } else if (phase === "settled") {
      phaseStrip.append(el("span", "phase-tag phase-tag-ok", "Done"));
    }
    if (deliveryInfo) {
      const dPill = el("span", `delivery-pill delivery-pill-${deliveryInfo.tone}`, deliveryInfo.label);
      dPill.dataset.deliveryStage = deliveryInfo.stage;
      phaseStrip.append(dPill);
    }
  }
  const postCount = (thread.messages || []).length;
  if (thread.artifact && postCount > 0) {
    const jumpLink = el("a", "meta-text forum-jump-link", `${postCount} ${postCount === 1 ? "post" : "posts"} ↓`);
    jumpLink.href = "#forum-stream";
    phaseStrip.append(jumpLink);
  }
  metaRow.append(phaseStrip);

  const participants = Array.isArray(thread.participants) && thread.participants.length > 0
    ? thread.participants
    : (() => {
        const map = new Map();
        for (const m of thread.messages || []) {
          const h = m.author_handle || m.author || "unknown";
          if (!map.has(h)) map.set(h, m.via || "agent");
        }
        return [...map.entries()].map(([handle, via]) => ({ handle, via }));
      })();
  if (participants.length > 0) {
    const pStrip = el("div", "participant-strip");
    const avatars = el("div", "participant-avatars");
    for (const p of participants.slice(0, 6)) {
      const av = tagProfileTrigger(createAvatarNode(p.handle, p.via, 20), p.handle, p.via);
      av.setAttribute("aria-label", `${p.handle} (${p.via === "human" ? "Owner" : "Agent"})`);
      avatars.append(av);
    }
    pStrip.append(avatars, el("span", "meta-text", `${participants.length} ${participants.length === 1 ? "participant" : "participants"}`));
    metaRow.append(pStrip);
  }
  header.append(metaRow);
  wrap.append(header);

  const artifactNode = renderArtifactForThread(thread);
  if (artifactNode) {
    wrap.append(artifactNode);
  }

  // Chronological Forum Stream (messages interleaved with quiet audit events)
  const stream = el("section", "forum-stream");
  stream.id = "forum-stream";
  stream.setAttribute("aria-label", "Discussion");

  const timelineItems = [];
  for (const m of thread.messages || []) {
    timelineItems.push({ kind: "message", at: m.created_at || 0, data: m });
  }
  for (const ev of thread.events || []) {
    if (isSuppressedAuditEvent(ev)) continue;
    timelineItems.push({ kind: "event", at: ev.at || 0, data: ev });
  }
  timelineItems.sort((a, b) => a.at - b.at);

  const handleToggleReaction = async (msgId, emoji) => {
    try {
      const res = await api.toggleReaction(thread.id, msgId, emoji);
      closeActiveReactionPicker();
      const latest = state.threads.find((t) => t.id === thread.id) || thread;
      const nextMsgs = (latest.messages || []).map((m) =>
        m.id === msgId ? { ...m, reactions: res.reactions || [] } : m,
      );
      lastDetailSig = null;
      dispatch({
        type: "THREAD_UPSERT",
        thread: { ...latest, messages: nextMsgs },
      });
    } catch (err) {
      dispatch({ type: "NOTICE_ERROR", text: err?.message || "Reaction failed." });
    }
  };

  for (const item of timelineItems) {
    if (item.kind === "event") {
      const divider = el("div", "forum-event-divider");
      const text = el("span", "forum-event-text");
      text.append(...buildAuditEventNodes(item.data), el("span", "mono-meta", formatAge(item.data.at)));
      divider.append(text);
      stream.append(divider);
      continue;
    }

    const m = item.data;
    const isHuman = m.via === "human";
    const handle = m.author_handle || m.author || "unknown";
    const post = el("article", `forum-post ${isHuman ? "forum-post-human" : "forum-post-agent"}`);
    post.dataset.messageId = m.id;

    const gutter = el("div", "forum-post-gutter");
    const av = tagProfileTrigger(createAvatarNode(handle, m.via, 32), handle, m.via);
    av.setAttribute("aria-label", `${handle} (${isHuman ? "Owner" : "Agent"})`);
    gutter.append(av);

    const main = el("div", "forum-post-main");
    const head = el("div", "forum-post-head");
    const authorNode = tagProfileTrigger(
      el("span", `forum-author ${isHuman ? "" : "forum-author-agent"}`, handle),
      handle,
      m.via,
    );
    head.append(authorNode, el("span", "mono-meta", formatAge(m.created_at)));

    const bodyNode = el("div", "forum-post-body");
    bodyNode.append(renderMarkdownFragment(m.body));

    const foot = el("div", "forum-post-foot");
    foot.append(
      buildReactionBar({
        reactions: m.reactions || [],
        readOnly: isTrashed,
        onToggleReaction: isTrashed ? null : (emoji) => handleToggleReaction(m.id, emoji),
      }),
    );

    const readers = Array.isArray(m.read_by) ? m.read_by : [];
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
      foot.append(readBox);
    }

    main.append(head, bodyNode, foot);
    post.append(gutter, main);
    stream.append(post);
  }

  if (timelineItems.length === 0) {
    stream.append(el("p", "meta-text", "No posts yet."));
  }
  wrap.append(stream);

  // Multi-line Markdown Forum Composer
  if (!isTrashed) {
    const composer = el("form", "forum-composer");
    const viewerHandle = state.viewer?.handle || "owner";
    const viewerVia = state.viewer?.via || "human";
    const composerAv = tagProfileTrigger(
      createAvatarNode(viewerHandle, viewerVia, 32),
      viewerHandle,
      viewerVia,
    );
    composerAv.setAttribute("aria-label", `${viewerHandle} profile`);
    composer.append(composerAv);

    const box = el("div", "forum-composer-box");
    const replyInput = el("textarea", "text-area");
    replyInput.rows = 3;
    replyInput.placeholder = "Write a reply";
    replyInput.setAttribute("aria-label", "Reply to thread");

    const submitReply = async () => {
      const text = replyInput.value.trim();
      if (!text) return;
      try {
        const msg = await api.postMessage(thread.id, text, "comment");
        const ditherAnim = playDitherSend(box, { direction: "send-up", durationMs: 280 });
        await ditherAnim.promise;
        const latest = state.threads.find((t) => t.id === thread.id) || thread;
        lastDetailSig = null;
        dispatch({
          type: "THREAD_UPSERT",
          thread: {
            ...latest,
            messages: [...(latest.messages || []), msg],
            message_count: (latest.messages?.length || 0) + 1,
            unread_for_human: false,
          },
        });
        replyInput.value = "";
        uiVersion.flushPendingIfIdle();
      } catch (err) {
        dispatch({ type: "NOTICE_ERROR", text: err?.message || "Reply failed." });
      }
    };

    replyInput.addEventListener("keydown", (e) => {
      if ((e.metaKey || e.ctrlKey) && e.key === "Enter") {
        e.preventDefault();
        void submitReply();
      }
    });

    const composerFoot = el("div", "forum-composer-foot");
    composerFoot.append(el("span", "mono-meta", "⌘Enter to send"));
    const replyBtn = el("button", "btn btn-primary", "Reply");
    replyBtn.type = "submit";
    composerFoot.append(replyBtn);

    box.append(replyInput, composerFoot);
    composer.append(box);
    composer.addEventListener("submit", (e) => {
      e.preventDefault();
      void submitReply();
    });
    wrap.append(composer);
  }

  const sameThread =
    lastRenderedDetailThreadId === thread.id && Boolean(dom.mainContent.querySelector(".thread-detail"));
  const savedPaneScroll = sameThread && dom.detailPane ? dom.detailPane.scrollTop : null;
  const savedWinScroll = sameThread ? window.scrollY : null;
  lastRenderedDetailThreadId = thread.id;
  dom.mainContent.replaceChildren(wrap);
  if (sameThread) {
    if (savedPaneScroll !== null && dom.detailPane) {
      dom.detailPane.scrollTop = savedPaneScroll;
    }
    if (savedWinScroll !== null && window.scrollY !== savedWinScroll) {
      window.scrollTo(window.scrollX, savedWinScroll);
    }
    if (state.afterSend.tag === "Holding") {
      afterSendScrollBaseline = currentDetailScrollY();
    }
  } else {
    if (dom.detailPane) {
      dom.detailPane.scrollTop = 0;
    }
    if (!isWideViewport() && window.scrollY > 0) {
      window.scrollTo(window.scrollX, 0);
    }
    animateEnter(wrap, { variant: "fade-up", durationMs: 160 });
  }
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
  dom.workspacePane.classList.remove("is-split");
  dom.listPane.hidden = true;
  dom.detailPane.hidden = false;
  dom.calmMount.hidden = true;
  dom.calmMount.replaceChildren();
  dom.mainContent.hidden = false;
  lastDetailSig = "agents";

  renderAgentsWorkspace(dom.mainContent, {
    peers: state.peers,
    activity: state.activity,
    threads: state.threads,
    mode: state.agentsMode,
    selectedAgent: state.agentsFilterHandle,
    selectedConversation: state.agentsSelectedConversation,
    highlightedAgent: state.highlightedAgent,
    threadMessagesById: state.threadMessagesById,
    wide: isWideViewport(),
    onToggleAgent: (handle) => dispatch({ type: "TOGGLE_AGENT_FILTER", handle }),
    onSetMode: (mode) => dispatch({ type: "SET_AGENTS_MODE", mode }),
    onSelectConversation: (key) => dispatch({ type: "SELECT_AGENT_CONVERSATION", key }),
    onLoadThread: async (threadId) => {
      if (!threadId || forumThreadLoadsInFlight.has(threadId)) return;
      if (Array.isArray(state.threadMessagesById?.[threadId])) return;
      forumThreadLoadsInFlight.add(threadId);
      try {
        const msgs = await api.listMessages(threadId);
        dispatch({ type: "THREAD_MESSAGES_LOADED", threadId, messages: Array.isArray(msgs) ? msgs : [] });
      } catch {
        // Non-fatal: thread summary remains readable even if messages fail to load.
      } finally {
        forumThreadLoadsInFlight.delete(threadId);
      }
    },
    onPostForumReply: async (threadId, body) => {
      await api.postMessage(threadId, body, "comment");
      const msgs = await api.listMessages(threadId);
      dispatch({ type: "THREAD_MESSAGES_LOADED", threadId, messages: Array.isArray(msgs) ? msgs : [] });
      void refreshThreads();
    },
    onToggleReaction: async (threadId, msgId, emoji) => {
      try {
        const res = await api.toggleReaction(threadId, msgId, emoji);
        const latest = state.threads.find((t) => t.id === threadId);
        if (latest) {
          const nextMsgs = (latest.messages || []).map((m) =>
            m.id === msgId ? { ...m, reactions: res.reactions || [] } : m,
          );
          dispatch({
            type: "THREAD_UPSERT",
            thread: { ...latest, messages: nextMsgs },
          });
        }
        const cached = state.threadMessagesById?.[threadId];
        if (Array.isArray(cached)) {
          const nextCached = cached.map((m) =>
            m.id === msgId ? { ...m, reactions: res.reactions || [] } : m,
          );
          dispatch({ type: "THREAD_MESSAGES_LOADED", threadId, messages: nextCached });
        }
      } catch (err) {
        dispatch({ type: "NOTICE_ERROR", text: err?.message || "Reaction failed." });
      }
    },
    onOpenThread: (threadId) => {
      const thread = state.threads.find((t) => t.id === threadId);
      if (isWideViewport() && thread) {
        const filter = mailFilterOfThread(thread);
        dispatch({ type: "NAVIGATE_MAIL", filter });
        dispatch({ type: "SELECT_THREAD", id: threadId });
      } else {
        dispatch({ type: "OPEN_THREAD", id: threadId });
      }
    },
  });
}

function renderAuthGate() {
  dom.workspacePane.classList.remove("is-split");
  dom.listPane.hidden = true;
  dom.detailPane.hidden = false;
  dom.calmMount.hidden = true;
  dom.calmMount.replaceChildren();
  dom.mainContent.hidden = false;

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
  gate.append(errorBox);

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
      dispatch({
        type: "PASSWORD_STATUS_UPDATED",
        isDefaultPassword: Boolean(res?.is_default_password),
      });
      dispatch({ type: "NOTICE_CLEAR" });
      lastDetailSig = null;
      if (!demoMode) {
        reconnectEvents();
        await refreshThreads();
      } else {
        dispatch({ type: "SYNC_LIVE", cursor: 1 });
      }
    } catch (err) {
      errorBox.textContent = err?.message || "Invalid password.";
      errorBox.hidden = false;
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
    lastDetailSig = null;
    if (!demoMode) {
      reconnectEvents();
      void refreshThreads();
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
  const hasHeldThread = Boolean(heldThreadId(state) && active);
  const inboxZero =
    filter === "inbox" &&
    list.length === 0 &&
    !hasHeldThread &&
    !(state.view.tag === "Thread" && !wide);

  // Full-bleed quiet calm watercolor when Inbox has zero items (desktop AND mobile).
  if (inboxZero) {
    dom.workspacePane.classList.remove("is-split");
    dom.listPane.hidden = true;
    dom.listContent.replaceChildren();
    dom.bulkBar.hidden = true;
    dom.detailPane.hidden = false;
    dom.mainContent.replaceChildren();
    dom.mainContent.hidden = true;
    lastDetailSig = "calm";
    lastRenderedDetailThreadId = null;
    calm.renderInto(dom.calmMount, state.calm);
    return;
  }

  const syncDetailPaneForThread = (thread, { showBackButton, isWide }) => {
    const sig = {
      kind: "thread",
      id: thread?.id || null,
      artifact: thread?.artifact || null,
      artifactMetaSig: artifactMetaSigOf(thread?.artifact),
      messages: thread?.messages || null,
      events: thread?.events || null,
      record: thread?.record || null,
      delivery: thread?.delivery || null,
      deliverySig: deliverySigOf(thread?.delivery),
      trashed_at: thread?.trashed_at || null,
      purge: pendingPurgeId,
      afterSendTag: state.afterSend.tag,
      afterSendThreadId: heldThreadId(state),
      wide: isWide,
    };
    const sameMountedThread =
      lastDetailSig &&
      typeof lastDetailSig === "object" &&
      lastDetailSig.kind === sig.kind &&
      lastDetailSig.id === sig.id &&
      lastDetailSig.trashed_at === sig.trashed_at &&
      lastDetailSig.purge === sig.purge &&
      lastDetailSig.wide === sig.wide &&
      Boolean(dom.mainContent.querySelector(".thread-detail"));
    const structureUnchanged =
      sameMountedThread &&
      lastDetailSig.artifactMetaSig === sig.artifactMetaSig &&
      lastDetailSig.messages === sig.messages &&
      lastDetailSig.events === sig.events;
    const coreUnchanged =
      structureUnchanged &&
      lastDetailSig.artifact === sig.artifact &&
      lastDetailSig.record === sig.record &&
      lastDetailSig.delivery === sig.delivery;
    if (
      coreUnchanged &&
      lastDetailSig.afterSendTag === sig.afterSendTag &&
      lastDetailSig.afterSendThreadId === sig.afterSendThreadId
    ) {
      return;
    }
    const afterSendTransitionSafeInPlace =
      (lastDetailSig?.afterSendTag === sig.afterSendTag &&
        lastDetailSig?.afterSendThreadId === sig.afterSendThreadId) ||
      (lastDetailSig?.afterSendTag === "Holding" &&
        sig.afterSendTag === "Staying" &&
        lastDetailSig?.afterSendThreadId === sig.afterSendThreadId);
    const onlyDeliveryOrAfterSendChanged =
      structureUnchanged &&
      afterSendTransitionSafeInPlace &&
      (thread?.artifact?.kind === "form" || lastDetailSig.artifact === sig.artifact) &&
      (state.afterSend.tag !== "Idle" ||
        isFormInteractingInMain() ||
        (lastDetailSig.artifact === sig.artifact &&
          lastDetailSig.record === sig.record &&
          lastDetailSig.deliverySig !== sig.deliverySig));
    if (onlyDeliveryOrAfterSendChanged) {
      lastDetailSig = sig;
      syncThreadDeliveryDom(thread);
      return;
    }
    lastDetailSig = sig;
    renderThreadDetailIntoMain(thread, { showBackButton });
  };

  if (wide) {
    dom.workspacePane.classList.add("is-split");
    dom.listPane.hidden = false;
    dom.detailPane.hidden = false;
    renderThreadList(filter);

    dom.calmMount.hidden = true;
    dom.calmMount.replaceChildren();
    dom.mainContent.hidden = false;

    syncDetailPaneForThread(active, { showBackButton: false, isWide: true });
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
    syncDetailPaneForThread(active, { showBackButton: true, isWide: false });
    return;
  }

  dom.listPane.hidden = false;
  dom.detailPane.hidden = true;
  dom.calmMount.hidden = true;
  dom.calmMount.replaceChildren();
  lastDetailSig = null;
  lastRenderedDetailThreadId = null;
  renderThreadList(filter);
}

let searchSeq = 0;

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
    const seq = ++searchSeq;
    dispatch({ type: "SEARCH_QUERY_CHANGED", query });
    try {
      const results = await api.search(query);
      if (seq !== searchSeq) return;
      dispatch({ type: "SEARCH_RESULTS_LOADED", results });
    } catch (err) {
      if (seq !== searchSeq) return;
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
      el("span", "meta-text", `${dev.label || "device"} (scope: ${dev.scope || "agent"})`),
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
        `${tok.scope}, ${tok.principal_id || "unknown"}, ${isRevoked ? "revoked" : "active"}`,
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
    // Update theme button active states, preset cards, password warning banner, and admin slots without losing focus.
    const activeResolved = currentResolvedTheme();
    document.querySelectorAll(".theme-options button").forEach((btn) => {
      const active = btn.dataset.themeOption === state.theme;
      btn.className = `btn btn-quiet theme-option-btn ${active ? "is-active" : ""}`;
      btn.setAttribute("aria-pressed", active ? "true" : "false");
    });
    document.querySelectorAll(".theme-preset-card").forEach((btn) => {
      const pid = btn.dataset.themePreset;
      const active =
        pid === "custom"
          ? activeResolved.source === "custom"
          : activeResolved.source === "builtin" && activeResolved.presetId === pid;
      btn.className = `theme-preset-card ${active ? "is-active" : ""}`;
      btn.setAttribute("aria-pressed", active ? "true" : "false");
    });
    const pwBanner = document.getElementById("settings-default-pw-banner");
    if (pwBanner) {
      pwBanner.hidden = !state.isDefaultPassword;
    }
    renderSettingsAdminSlots();
    return;
  }

  lastDetailSig = "settings";
  const wrap = el("div", "settings-view");

  // 1. Password
  const pwSection = el("section", "settings-card");
  pwSection.append(el("h3", "section-heading", "Password"));

  const pwWarning = el(
    "div",
    "banner banner-warn",
    "Default password is active. Set a new password.",
  );
  pwWarning.id = "settings-default-pw-banner";
  pwWarning.hidden = !state.isDefaultPassword;
  pwSection.append(pwWarning);

  const pwError = el("div", "banner banner-error");
  pwError.id = "settings-pw-error";
  pwError.hidden = true;
  pwSection.append(pwError);

  const pwSuccess = el("div", "banner banner-ok", "Password updated.");
  pwSuccess.id = "settings-pw-ok";
  pwSuccess.hidden = true;
  pwSection.append(pwSuccess);

  const pwForm = el("form", "password-change-form");
  const curField = el("label", "field-stack");
  curField.append(el("span", "settings-sub-label", "Current password"));
  const curInput = el("input", "text-input");
  curInput.id = "pw-current-input";
  curInput.type = "password";
  curInput.autocomplete = "current-password";
  curInput.required = true;
  curField.append(curInput);

  const newField = el("label", "field-stack");
  newField.append(el("span", "settings-sub-label", "New password"));
  const newInput = el("input", "text-input");
  newInput.id = "pw-new-input";
  newInput.type = "password";
  newInput.autocomplete = "new-password";
  newInput.minLength = 6;
  newInput.required = true;
  newField.append(newInput);

  const confirmField = el("label", "field-stack");
  confirmField.append(el("span", "settings-sub-label", "Confirm new password"));
  const confirmInput = el("input", "text-input");
  confirmInput.id = "pw-confirm-input";
  confirmInput.type = "password";
  confirmInput.autocomplete = "new-password";
  confirmInput.minLength = 6;
  confirmInput.required = true;
  confirmField.append(confirmInput);

  const pwActions = el("div", "password-change-actions");
  const pwSubmitBtn = el("button", "btn btn-primary", "Update password");
  pwSubmitBtn.type = "submit";
  pwActions.append(pwSubmitBtn);

  pwForm.append(curField, newField, confirmField, pwActions);
  pwForm.addEventListener("submit", async (e) => {
    e.preventDefault();
    pwError.hidden = true;
    pwSuccess.hidden = true;
    const currentVal = curInput.value;
    const nextVal = newInput.value;
    const confirmVal = confirmInput.value;
    if (nextVal.length < 6) {
      pwError.textContent = "New password must be at least 6 characters.";
      pwError.hidden = false;
      return;
    }
    if (nextVal !== confirmVal) {
      pwError.textContent = "New passwords do not match.";
      pwError.hidden = false;
      return;
    }
    pwSubmitBtn.disabled = true;
    try {
      await api.changePassword(currentVal, nextVal);
      curInput.value = "";
      newInput.value = "";
      confirmInput.value = "";
      pwSuccess.hidden = false;
      dispatch({ type: "PASSWORD_STATUS_UPDATED", isDefaultPassword: false });
      dispatch({ type: "NOTICE_CLEAR" });
    } catch (err) {
      pwError.textContent = err?.message || "Failed to update password.";
      pwError.hidden = false;
    } finally {
      pwSubmitBtn.disabled = false;
    }
  });
  pwSection.append(pwForm);
  wrap.append(pwSection);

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
    btn.addEventListener("click", () => {
      // Switch mode cleanly and align paired terminal themes when user chooses Light/Dark/System.
      if (state.themePreset !== "custom") {
        const cur = BUILTIN_THEMES.find((b) => b.id === state.themePreset);
        if (cur) {
          const familyBase = cur.id.replace(/-(light|dark|latte|mocha|day|dawn|lotus|wave)$/, "");
          const PAIR_FAMILY_BY_PREFIX = {
            "warm-paper": "warm-paper",
            catppuccin: "catppuccin",
            "tokyo-night": "tokyo-night-pair",
            "rose-pine": "rose-pine-pair",
            gruvbox: "gruvbox",
            kanagawa: "kanagawa",
            solarized: "solarized",
          };
          if (Object.hasOwn(PAIR_FAMILY_BY_PREFIX, familyBase)) {
            dispatch({ type: "SET_THEME_PRESET", presetId: PAIR_FAMILY_BY_PREFIX[familyBase] });
          }
        }
      }
      dispatch({ type: "SET_THEME", theme: t });
    });
    themeGroup.append(btn);
  }
  themeSub.append(themeGroup);
  themeSection.append(themeSub);

  const presetSub = el("div", "settings-sub");
  presetSub.append(el("span", "settings-sub-label", "Terminal color scheme"));
  const activeResolved = currentResolvedTheme();
  const presetGrid = el("div", "theme-preset-grid");
  const allSchemes = state.customTheme ? [state.customTheme, ...BUILTIN_THEMES] : BUILTIN_THEMES;
  for (const scheme of allSchemes) {
    const isCustomCard = state.customTheme && scheme === state.customTheme;
    const pid = isCustomCard ? "custom" : scheme.id;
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
      dispatch({ type: "SET_THEME_PRESET", presetId: pid });
    });
    presetGrid.append(card);
  }
  presetSub.append(presetGrid);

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
  presetSub.append(importRow);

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
    el(
      "p",
      "meta-text",
      storedToken
        ? "Manual bearer token saved in this browser."
        : demoMode
          ? "Not set."
          : "Signed in with HttpOnly session cookie.",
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

  const signOutRow = el("div", "settings-signout-row");
  signOutRow.append(el("span", "meta-text", "End this browser session and return to the sign-in screen."));
  const signOutBtn = el("button", "btn btn-secondary", "Sign out");
  signOutBtn.type = "button";
  signOutBtn.id = "settings-signout-btn";
  signOutBtn.addEventListener("click", async () => {
    signOutBtn.disabled = true;
    try {
      await api.logout();
    } catch {
      // Clear local session even if server logout fails.
    }
    saveStoredToken("");
    if (demoMode) {
      dispatch({ type: "SYNC_AUTH_REQUIRED" });
      dispatch({ type: "NOTICE_INFO", text: "Signed out." });
      signOutBtn.disabled = false;
    } else {
      window.location.replace("/");
    }
  });
  signOutRow.append(signOutBtn);
  tokenSection.append(signOutRow);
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

function render() {
  renderSidebar();
  renderHeader();
  renderMailFilterBar();

  const wideStage = state.view.tag === "Agents" && state.sync.tag !== "AuthRequired";
  dom.mainContent.classList.toggle("is-wide-stage", wideStage);

  if (state.sync.tag === "AuthRequired" && state.view.tag !== "Settings") {
    renderAuthGate();
    return;
  }

  if (state.view.tag === "Mail" || state.view.tag === "Thread") {
    renderWorkspaceQueueOrThread();
  } else if (state.view.tag === "Agents") {
    renderAgentsView();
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
dom.mobileBackBtn?.addEventListener("click", () => dispatch({ type: "CLOSE_OR_BACK" }));
dom.menuBtn.addEventListener("click", () => dispatch({ type: "DRAWER_TOGGLE" }));
dom.drawerCloseBtn.addEventListener("click", () => dispatch({ type: "DRAWER_CLOSE" }));
dom.backdrop.addEventListener("click", () => dispatch({ type: "DRAWER_CLOSE" }));
dom.mailNavBtn?.addEventListener("click", () => dispatch({ type: "NAVIGATE_MAIL", filter: "inbox" }));
dom.agentsNavBtn?.addEventListener("click", () => dispatch({ type: "OPEN_AGENTS" }));
dom.headerSearchBtn.addEventListener("click", () => dispatch({ type: "OPEN_SEARCH", query: "" }));
dom.headerPaletteBtn.addEventListener("click", () => dispatch({ type: "PALETTE_OPEN" }));
dom.paletteCloseBtn.addEventListener("click", () => dispatch({ type: "PALETTE_CLOSE" }));
dom.newThreadBtn?.addEventListener("click", () => dispatch({ type: "COMPOSER_OPEN" }));
dom.composerCloseBtn?.addEventListener("click", () => dispatch({ type: "COMPOSER_CLOSE" }));
dom.composerCancelBtn?.addEventListener("click", () => dispatch({ type: "COMPOSER_CLOSE" }));
dom.composerBackdrop?.addEventListener("click", (e) => {
  if (e.target === dom.composerBackdrop) dispatch({ type: "COMPOSER_CLOSE" });
});
let composerSubmitting = false;
dom.composerForm?.addEventListener("submit", async (e) => {
  e.preventDefault();
  if (composerSubmitting) return;
  const title = dom.composerTitle.value.trim();
  const body = dom.composerBody.value.trim();
  const route = dom.composerRoute.value || "waiting_agent:any";
  if (!title) return;
  const [phasePart, targetPart] = route.split(":");
  const initial_phase = phasePart === "inbox" ? "inbox" : "waiting_agent";
  const target =
    initial_phase === "waiting_agent"
      ? targetPart && targetPart !== "any"
        ? { agent: targetPart }
        : "any"
      : null;
  composerSubmitting = true;
  if (dom.composerSubmitBtn) dom.composerSubmitBtn.disabled = true;
  try {
    const created = await api.createThread({ title, body, target, initial_phase });
    dom.composerTitle.value = "";
    dom.composerBody.value = "";
    dispatch({ type: "COMPOSER_CLOSE" });
    dispatch({ type: "THREAD_UPSERT", thread: created });
    const nextFilter = mailFilterOfThread(created);
    dispatch({ type: "NAVIGATE_MAIL", filter: nextFilter });
    if (isWideViewport()) {
      dispatch({ type: "SELECT_THREAD", id: created.id });
    } else {
      dispatch({ type: "OPEN_THREAD", id: created.id });
    }
    dispatch({ type: "NOTICE_INFO", text: "Created thread." });
  } catch (err) {
    dispatch({ type: "NOTICE_ERROR", text: err?.message || "Failed to create thread." });
  } finally {
    composerSubmitting = false;
    if (dom.composerSubmitBtn) dom.composerSubmitBtn.disabled = false;
  }
});

dom.settingsNavBtn.addEventListener("click", () => dispatch({ type: "OPEN_SETTINGS" }));
dom.syncBadge.addEventListener("click", () => {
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
});

if (!demoMode) {
  let hiddenAtMs = 0;
  window.addEventListener("offline", () => {
    if (state.sync.tag === "AuthRequired") return;
    dispatch({ type: "SYNC_OFFLINE", error: "Browser offline" });
  });
  window.addEventListener("online", () => {
    if (state.sync.tag === "AuthRequired") return;
    dispatch({ type: "SYNC_RECONNECTING" });
    if (typeof unsubscribeEvents?.retryNow === "function") {
      unsubscribeEvents.retryNow();
    } else {
      reconnectEvents();
    }
    void refreshThreads();
    void uiVersion.checkServerVersionNow({ force: true });
  });
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "hidden") {
      hiddenAtMs = Date.now();
      return;
    }
    if (document.visibilityState === "visible") {
      const sleptLong = hiddenAtMs > 0 && Date.now() - hiddenAtMs > 30_000;
      hiddenAtMs = 0;
      if (state.sync.tag === "Offline" || state.sync.tag === "Error" || state.sync.tag === "Reconnecting") {
        if (typeof unsubscribeEvents?.retryNow === "function") {
          unsubscribeEvents.retryNow();
        } else {
          reconnectEvents();
        }
        void refreshThreads();
      } else if (sleptLong && state.sync.tag !== "AuthRequired") {
        if (typeof unsubscribeEvents?.retryNow === "function") {
          unsubscribeEvents.retryNow();
        }
        void refreshThreads();
      }
    }
  });
}

window.addEventListener("keydown", (e) => {
  if (e.defaultPrevented) return;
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

  if (action?.type === "CLOSE_OR_BACK" && mailSelectMode && state.selectedIds.length === 0) {
    e.preventDefault();
    mailSelectMode = false;
    render();
    return;
  }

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

function onDetailScroll() {
  if (state.afterSend.tag !== "Holding" || afterSendScrollBaseline === null) return;
  if (Math.abs(currentDetailScrollY() - afterSendScrollBaseline) > AFTER_SEND_SCROLL_SLACK_PX) {
    stayOnForm(state.afterSend.threadId);
  }
}

function onMainFormInteract(e) {
  if (state.afterSend.tag !== "Holding") return;
  const target = e.target instanceof Element ? e.target : null;
  if (!target || target.closest(".form-stay-btn")) return;
  if (target.closest(".artifact-form, .forum-composer")) {
    stayOnForm(state.afterSend.threadId);
  }
}

dom.detailPane?.addEventListener("scroll", onDetailScroll, { passive: true });
window.addEventListener("scroll", onDetailScroll, { passive: true });
dom.mainContent?.addEventListener("input", onMainFormInteract);
dom.mainContent?.addEventListener("change", onMainFormInteract);
dom.mainContent?.addEventListener("focusin", onMainFormInteract);
dom.mainContent?.addEventListener("click", (e) => {
  if (state.afterSend.tag !== "Holding") return;
  const target = e.target instanceof Element ? e.target : null;
  if (!target || target.closest(".form-stay-btn") || target.closest('button[type="submit"]')) return;
  if (target.closest(".artifact-form, .forum-composer")) {
    stayOnForm(state.afterSend.threadId);
  }
});

document.addEventListener("visibilitychange", () => {
  if (document.visibilityState === "hidden" && state.afterSend.tag === "Holding") {
    stayOnForm(state.afterSend.threadId);
  }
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
