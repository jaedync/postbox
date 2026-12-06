// Postbox Web PWA application bootstrap and reactive view renderer.

import {
  createApiClient,
  hunkStateFromAction,
  loadStoredToken,
  normalizeArtifact,
  saveStoredToken,
} from "./api.js";
import { createCalmController } from "./calm.js";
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
  THEMES,
  bucketCounts,
  createInitialState,
  mapKeyToAction,
  reduce,
  syncDisplayOf,
  visibleThreads,
} from "./state.js";

const THEME_STORAGE_KEY = "postbox_theme";
const BUCKET_LABELS = {
  inbox: "Inbox",
  working: "Working",
  snoozed: "Snoozed",
  settled: "Settled",
};
const COMMAND_NOTICE_LABELS = {
  claim: "Claimed thread.",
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

function formatAge(epochSecs) {
  if (!epochSecs) return "";
  const delta = Math.max(0, Math.floor(Date.now() / 1000) - epochSecs);
  if (delta < 60) return "now";
  if (delta < 3600) return `${Math.floor(delta / 60)}m`;
  if (delta < 86400) return `${Math.floor(delta / 3600)}h`;
  return `${Math.floor(delta / 86400)}d`;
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

const params = new URLSearchParams(window.location.search);
const demoMode = params.get("demo") === "1";
const darkMedia = window.matchMedia("(prefers-color-scheme: dark)");

const api = createApiClient({ demoMode });
let state = createInitialState({
  theme: readStoredTheme(),
  demoMode,
});
const artifactLoadsInFlight = new Set();
let unsubscribeEvents = null;

const dom = {
  sidebar: document.getElementById("sidebar"),
  sidebarFoot: document.getElementById("sidebar-foot"),
  backdrop: document.getElementById("drawer-backdrop"),
  menuBtn: document.getElementById("menu-btn"),
  drawerCloseBtn: document.getElementById("drawer-close-btn"),
  navList: document.getElementById("bucket-nav"),
  searchNavBtn: document.getElementById("nav-search-btn"),
  settingsNavBtn: document.getElementById("nav-settings-btn"),
  headerSearchBtn: document.getElementById("header-search-btn"),
  syncBadge: document.getElementById("sync-status"),
  pageTitle: document.getElementById("page-title"),
  toZeroCounter: document.getElementById("to-zero-counter"),
  noticeBar: document.getElementById("notice-bar"),
  mainContent: document.getElementById("main-content"),
  calmMount: document.getElementById("calm-mount"),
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

const calm = createCalmController({
  dispatch: (action) => dispatch(action),
  isDark: isDarkActive,
  paintingBaseUrl: "/paintings",
});

function dispatch(action) {
  const prev = state;
  state = reduce(state, action);
  if (state.theme !== prev.theme) {
    writeStoredTheme(state.theme);
    applyThemeAttribute();
  }
  render();
  syncCalm();
  if (state.view.tag === "Thread" && (prev.view.tag !== "Thread" || prev.view.id !== state.view.id)) {
    void ensureThreadArtifact(state.view.id);
  }
}

function syncCalm() {
  const counts = bucketCounts(state.threads);
  const shouldShow =
    state.view.tag === "Queue" &&
    state.view.bucket === "inbox" &&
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

  if (!demoMode && (kind === "markdown" || kind === "html")) {
    const res = await api.getArtifactComments(artifactId).catch(() => null);
    comments = Array.isArray(res?.comments) ? res.comments : [];
  } else if (!demoMode && kind === "form") {
    answersEnvelope = await api.getArtifactAnswers(artifactId).catch(() => null);
  }

  return normalizeArtifact(raw, { comments, answersEnvelope });
}

async function ensureThreadArtifact(threadId) {
  if (demoMode || !threadId || artifactLoadsInFlight.has(threadId)) return;
  const current = state.threads.find((t) => t.id === threadId);
  if (!current || current.artifact) return;

  artifactLoadsInFlight.add(threadId);
  try {
    let artifactId = current.artifact_id || null;
    if (!artifactId) {
      const listed = await api.listArtifacts({ limit: 100 }).catch(() => null);
      const match = (listed?.artifacts || []).find((a) => a.thread_id === threadId);
      artifactId = match?.id || null;
    }
    if (!artifactId) return;

    const loaded = await loadNormalizedArtifact(artifactId);
    if (!loaded) return;

    const latest = state.threads.find((t) => t.id === threadId) || current;
    dispatch({
      type: "THREAD_UPSERT",
      thread: {
        ...latest,
        artifact_id: artifactId,
        artifact_kind: latest.artifact_kind ?? loaded.kind,
        artifact: loaded,
      },
    });
  } catch (err) {
    dispatch({ type: "NOTICE_ERROR", text: err?.message || "Failed to load artifact." });
  } finally {
    artifactLoadsInFlight.delete(threadId);
  }
}

async function runThreadCommand(threadId, action) {
  try {
    const res = await api.sendCommand(threadId, action);
    const nextState = res?.next?.state || { phase: action === "settle" ? "settled" : action === "snooze" ? "snoozed" : "working" };
    dispatch({
      type: "THREAD_PHASE_CHANGED",
      id: threadId,
      state: nextState,
      approval: res?.next?.approval,
    });
    if (state.view.tag === "Thread" && state.view.id === threadId && (action === "settle" || action === "snooze")) {
      dispatch({ type: "CLOSE_OR_BACK" });
    }
    const counts = bucketCounts(state.threads);
    if (state.view.tag === "Queue" && state.view.bucket === "inbox" && counts.inbox === 0) {
      dispatch({ type: "NOTICE_CLEAR" });
    } else {
      dispatch({ type: "NOTICE_INFO", text: COMMAND_NOTICE_LABELS[action] || "Updated thread." });
    }
  } catch (err) {
    dispatch({ type: "NOTICE_ERROR", text: err?.message || "Command failed." });
  }
}

async function refreshThreads() {
  try {
    const threads = await api.listThreads();
    dispatch({ type: "THREADS_LOADED", threads });
  } catch (err) {
    if (err?.status === 401 || err?.status === 403) {
      dispatch({ type: "SYNC_AUTH_REQUIRED" });
    } else {
      dispatch({ type: "SYNC_OFFLINE", error: err?.message || "Failed to load threads" });
    }
  }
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
  const counts = bucketCounts(state.threads);
  dom.navList.replaceChildren();

  for (const bucket of BUCKETS) {
    const active = state.view.tag === "Queue" && state.view.bucket === bucket;
    const btn = el("button", `nav-item ${active ? "is-active" : ""}`);
    btn.type = "button";
    btn.dataset.bucket = bucket;
    btn.setAttribute("aria-current", active ? "page" : "false");

    const label = el("span", "nav-label", BUCKET_LABELS[bucket]);
    const count = el("span", "nav-count", String(counts[bucket]));
    btn.append(label, count);
    btn.addEventListener("click", () => dispatch({ type: "NAVIGATE_BUCKET", bucket }));
    dom.navList.append(btn);
  }

  dom.searchNavBtn.classList.toggle("is-active", state.view.tag === "Search");
  dom.settingsNavBtn.classList.toggle("is-active", state.view.tag === "Settings");

  // Sync status: hidden during normal Idle / Live operation; shown only on exceptional states.
  const syncDisplay = syncDisplayOf(state.sync);
  dom.syncBadge.dataset.sync = syncDisplay.attr;
  dom.syncBadge.textContent = syncDisplay.text;
  dom.syncBadge.hidden = !syncDisplay.visible;
  if (dom.sidebarFoot) {
    dom.sidebarFoot.hidden = !syncDisplay.visible;
  }

  // Mobile drawer state
  dom.sidebar.classList.toggle("is-open", state.drawerOpen);
  dom.sidebar.setAttribute("aria-hidden", window.innerWidth <= 768 && !state.drawerOpen ? "true" : "false");
  dom.backdrop.hidden = !state.drawerOpen;
  dom.menuBtn.setAttribute("aria-expanded", state.drawerOpen ? "true" : "false");
}

function renderHeader() {
  const counts = bucketCounts(state.threads);
  if (state.view.tag === "Queue") {
    dom.pageTitle.textContent = BUCKET_LABELS[state.view.bucket];
    if (state.view.bucket === "inbox") {
      dom.toZeroCounter.hidden = false;
      dom.toZeroCounter.textContent = `${counts.inbox} to zero`;
    } else {
      dom.toZeroCounter.hidden = true;
    }
  } else if (state.view.tag === "Thread") {
    const t = state.threads.find((x) => x.id === state.view.id);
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
    dom.noticeBar.textContent = "";
  } else {
    dom.noticeBar.hidden = false;
    dom.noticeBar.className = `notice-bar ${state.notice.tag === "Error" ? "is-error" : "is-info"}`;
    dom.noticeBar.replaceChildren(el("span", null, state.notice.text));
    const dismiss = el("button", "btn btn-quiet notice-dismiss", "Dismiss");
    dismiss.type = "button";
    dismiss.addEventListener("click", () => dispatch({ type: "NOTICE_CLEAR" }));
    dom.noticeBar.append(dismiss);
  }
}

function renderQueueView() {
  if (state.sync.tag === "AuthRequired") {
    dom.calmMount.hidden = true;
    dom.calmMount.replaceChildren();
    dom.mainContent.hidden = false;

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
    return;
  }

  const list = visibleThreads(state);
  const bucket = state.view.bucket;

  if (bucket === "inbox" && list.length === 0) {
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

  if (list.length === 0) {
    const empty = el("div", "empty-state");
    empty.append(el("p", null, `No threads in ${BUCKET_LABELS[bucket]}.`));
    dom.mainContent.replaceChildren(empty);
    return;
  }

  const ul = el("ul", "thread-list");
  ul.setAttribute("role", "list");

  list.forEach((thread, idx) => {
    const li = el("li", `thread-row ${idx === state.selectedIndex ? "is-selected" : ""}`);
    li.dataset.threadId = thread.id;

    const mainBtn = el("button", "thread-row-main");
    mainBtn.type = "button";
    mainBtn.addEventListener("click", () => dispatch({ type: "OPEN_THREAD", id: thread.id }));

    const top = el("div", "thread-row-top");
    top.append(el("span", "thread-title", thread.title));

    const meta = el("div", "thread-row-meta");
    if (thread.record?.approval?.pending) {
      meta.append(el("span", "meta-status meta-status-approval", "Needs approval"));
    }
    if (thread.record?.state?.owner) {
      meta.append(el("span", "meta-text", thread.record.state.owner));
    }
    meta.append(el("span", "meta-text", formatAge(thread.updated_at)));
    top.append(meta);

    mainBtn.append(top);
    if (thread.summary) {
      mainBtn.append(el("p", "thread-summary", thread.summary));
    }

    const actions = el("div", "thread-row-actions");
    if (bucket !== "settled") {
      const settleBtn = el("button", "btn btn-quiet row-settle-btn", "Settle");
      settleBtn.type = "button";
      settleBtn.setAttribute("aria-label", `Settle ${thread.title}`);
      settleBtn.addEventListener("click", (e) => {
        e.stopPropagation();
        void runThreadCommand(thread.id, "settle");
      });
      actions.append(settleBtn);
    }

    li.append(mainBtn, actions);
    ul.append(li);
  });

  dom.mainContent.replaceChildren(ul);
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

          // Never fake thread approval locally; refresh both artifact and thread state from server.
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
          const decision = res?.decision || (action === "pick" ? "picked" : action === "remove" ? "removed" : "unreviewed");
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

function renderThreadView() {
  dom.calmMount.hidden = true;
  dom.calmMount.replaceChildren();
  dom.mainContent.hidden = false;

  const thread = state.threads.find((x) => x.id === state.view.id);
  if (!thread) {
    const missing = el("div", "empty-state");
    missing.append(el("p", null, "Thread not found."));
    const back = el("button", "btn btn-secondary", "Back to queue");
    back.type = "button";
    back.addEventListener("click", () => dispatch({ type: "CLOSE_OR_BACK" }));
    missing.append(back);
    dom.mainContent.replaceChildren(missing);
    return;
  }

  const wrap = el("div", "thread-detail");

  const toolbar = el("div", "thread-toolbar");
  const backBtn = el("button", "btn btn-quiet", "Back");
  backBtn.type = "button";
  backBtn.addEventListener("click", () => dispatch({ type: "CLOSE_OR_BACK" }));

  const cmdGroup = el("div", "thread-commands");
  const claimBtn = el("button", "btn btn-secondary", "Claim");
  claimBtn.type = "button";
  claimBtn.addEventListener("click", () => void runThreadCommand(thread.id, "claim"));

  const snoozeBtn = el("button", "btn btn-secondary", "Snooze");
  snoozeBtn.type = "button";
  snoozeBtn.addEventListener("click", () => void runThreadCommand(thread.id, "snooze"));

  const settleBtn = el("button", "btn btn-primary", "Settle");
  settleBtn.type = "button";
  settleBtn.addEventListener("click", () => void runThreadCommand(thread.id, "settle"));

  cmdGroup.append(claimBtn, snoozeBtn, settleBtn);
  toolbar.append(backBtn, cmdGroup);
  wrap.append(toolbar);

  if (thread.record?.approval?.approved_by === "human") {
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

  // Messages section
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

  wrap.append(msgSection);
  dom.mainContent.replaceChildren(wrap);
}

function renderSearchView() {
  dom.calmMount.hidden = true;
  dom.calmMount.replaceChildren();
  dom.mainContent.hidden = false;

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

function renderSettingsView() {
  dom.calmMount.hidden = true;
  dom.calmMount.replaceChildren();
  dom.mainContent.hidden = false;

  const wrap = el("div", "settings-view");

  // Appearance: Theme selector
  const themeSection = el("section", "settings-card");
  themeSection.append(el("h3", "section-heading", "Appearance"));

  const themeSub = el("div", "settings-sub");
  themeSub.append(el("span", "settings-sub-label", "Theme"));
  const themeGroup = el("div", "theme-options");
  for (const t of THEMES) {
    const labelText = t.charAt(0).toUpperCase() + t.slice(1);
    const btn = el("button", `btn ${state.theme === t ? "btn-primary" : "btn-secondary"}`, labelText);
    btn.type = "button";
    btn.setAttribute("aria-pressed", state.theme === t ? "true" : "false");
    btn.addEventListener("click", () => dispatch({ type: "SET_THEME", theme: t }));
    themeGroup.append(btn);
  }
  themeSub.append(themeGroup);

  themeSection.append(themeSub);
  wrap.append(themeSection);

  // API token setting
  const storedToken = loadStoredToken();
  const tokenSection = el("section", "settings-card");
  tokenSection.append(el("h3", "section-heading", "Access token"));
  const tokenStatus = el(
    "p",
    "meta-text",
    storedToken ? "Token saved in browser storage." : "No token saved.",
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
    }
  });
  tokenSection.append(tokenStatus, tokenForm);
  wrap.append(tokenSection);

  // Keyboard shortcuts reference
  const keysSection = el("section", "settings-card");
  keysSection.append(el("h3", "section-heading", "Keyboard shortcuts"));
  const shortcuts = [
    ["j / k", "Move selection"],
    ["Enter", "Open thread"],
    ["c", "Claim thread"],
    ["s", "Snooze thread"],
    ["e", "Settle thread"],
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
}

function render() {
  renderSidebar();
  renderHeader();

  if (state.view.tag === "Queue") {
    renderQueueView();
  } else if (state.view.tag === "Thread") {
    renderThreadView();
  } else if (state.view.tag === "Search") {
    renderSearchView();
  } else if (state.view.tag === "Settings") {
    renderSettingsView();
  }
}

// Event bindings
dom.menuBtn.addEventListener("click", () => dispatch({ type: "DRAWER_TOGGLE" }));
dom.drawerCloseBtn.addEventListener("click", () => dispatch({ type: "DRAWER_CLOSE" }));
dom.backdrop.addEventListener("click", () => dispatch({ type: "DRAWER_CLOSE" }));
dom.searchNavBtn.addEventListener("click", () => dispatch({ type: "OPEN_SEARCH", query: "" }));
dom.headerSearchBtn.addEventListener("click", () => dispatch({ type: "OPEN_SEARCH", query: "" }));
dom.settingsNavBtn.addEventListener("click", () => dispatch({ type: "OPEN_SETTINGS" }));
dom.syncBadge.addEventListener("click", () => {
  if (state.sync.tag === "AuthRequired") {
    dispatch({ type: "OPEN_SETTINGS" });
  }
});

window.addEventListener("keydown", (e) => {
  const action = mapKeyToAction(state, {
    key: e.key,
    metaKey: e.metaKey,
    ctrlKey: e.ctrlKey,
    altKey: e.altKey,
    inEditable: isEditableElement(e.target),
  });
  if (!action) return;
  e.preventDefault();
  if (action.type === "COMMAND_THREAD") {
    void runThreadCommand(action.id, action.action);
  } else {
    dispatch(action);
  }
});

darkMedia.addEventListener("change", () => {
  applyThemeAttribute();
  if (state.calm.tag !== "Hidden") render();
});

// Register PWA service worker cleanly when supported.
if ("serviceWorker" in navigator && window.isSecureContext) {
  navigator.serviceWorker.register("./sw.js").catch(() => {
    // Non-fatal in local/test contexts.
  });
}

// Initial boot
applyThemeAttribute();
render();
void refreshThreads();
reconnectEvents();
