// Theme-aware floating profile annotation popover for Agents and Owner.
// Explicit closed lifecycle (Closed | PendingOpen | Open | PendingClose | Disposed),
// polite mouse hover open/leave bridge, keyboard focus support, touch tap support,
// and strict viewport clamping (zero overflow on desktop, iPad, or iPhone).

const POPOVER_GAP_PX = 8;
const VIEWPORT_MARGIN_PX = 12;
const DEFAULT_OPEN_DELAY_MS = 180;
const DEFAULT_CLOSE_DELAY_MS = 140;

export const POPOVER_PHASES = Object.freeze([
  "Closed",
  "PendingOpen",
  "Open",
  "PendingClose",
  "Disposed",
]);

const HARNESS_LABELS = Object.freeze({
  pi: "Pi",
  "pi-agent": "Pi",
  "claude-code": "Claude Code",
  claude_code: "Claude Code",
  claude: "Claude Code",
  antigravity: "Antigravity",
  agy: "Antigravity",
  codex: "Codex",
  "openai-codex": "Codex",
  opencode: "OpenCode",
  cursor: "Cursor",
  windsurf: "Windsurf",
  amp: "Amp",
});

export function createPopoverState() {
  return Object.freeze({
    phase: "Closed",
    handle: null,
    via: null,
    triggerMode: null,
  });
}

/**
 * Single pure transition function for the profile popover lifecycle.
 */
export function transitionPopoverState(state, event) {
  if (!state || state.phase === "Disposed" || !event || typeof event !== "object") {
    return state;
  }
  switch (event.type) {
    case "DISPOSE":
      return Object.freeze({ phase: "Disposed", handle: null, via: null, triggerMode: null });
    case "QUEUE_OPEN": {
      const handle = typeof event.handle === "string" ? event.handle.trim() : "";
      if (!handle) return state;
      const via = event.via === "human" ? "human" : "agent";
      if (state.phase === "Open" && state.handle === handle && state.via === via) {
        return state;
      }
      return Object.freeze({
        phase: "PendingOpen",
        handle,
        via,
        triggerMode: event.triggerMode || "hover",
      });
    }
    case "OPEN_NOW": {
      const handle = typeof event.handle === "string" ? event.handle.trim() : "";
      if (!handle) return state;
      return Object.freeze({
        phase: "Open",
        handle,
        via: event.via === "human" ? "human" : "agent",
        triggerMode: event.triggerMode || state.triggerMode || "hover",
      });
    }
    case "QUEUE_CLOSE": {
      if (state.phase === "Closed") return state;
      if (state.phase === "PendingOpen") {
        return createPopoverState();
      }
      return Object.freeze({
        phase: "PendingClose",
        handle: state.handle,
        via: state.via,
        triggerMode: state.triggerMode,
      });
    }
    case "CANCEL_CLOSE": {
      if (state.phase !== "PendingClose") return state;
      return Object.freeze({
        phase: "Open",
        handle: state.handle,
        via: state.via,
        triggerMode: state.triggerMode,
      });
    }
    case "CLOSE_NOW":
      return state.phase === "Closed" ? state : createPopoverState();
    default:
      return state;
  }
}

export function formatHarnessLabel(raw) {
  const clean = typeof raw === "string" ? raw.trim() : "";
  if (!clean) return "";
  const lower = clean.toLowerCase();
  if (Object.hasOwn(HARNESS_LABELS, lower)) {
    return HARNESS_LABELS[lower];
  }
  return clean
    .split(/[-_\s]+/)
    .filter(Boolean)
    .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
    .join(" ");
}

export function formatModelLabel(raw) {
  const clean = typeof raw === "string" ? raw.trim() : "";
  if (!clean || clean.length > 128) return "";
  return clean;
}

export function formatShortModelLabel(raw) {
  const clean = formatModelLabel(raw);
  if (!clean) return "";
  const slashIdx = clean.lastIndexOf("/");
  if (slashIdx > 0 && slashIdx < clean.length - 1) {
    return clean.slice(slashIdx + 1).trim() || clean;
  }
  return clean;
}

export function formatPeerStatus(status) {
  const norm = typeof status === "string" ? status.trim().toLowerCase() : "";
  if (norm === "online") return Object.freeze({ label: "Online", tone: "online" });
  if (norm === "stale") return Object.freeze({ label: "Stale", tone: "stale" });
  return Object.freeze({ label: "Offline", tone: "offline" });
}

export function formatWorkspacePath(rawCwd) {
  const clean = typeof rawCwd === "string" ? rawCwd.trim() : "";
  if (!clean) return "";
  const norm = clean.replace(/\\/g, "/").replace(/\/+$/, "");
  if (!norm) return "";
  const lower = norm.toLowerCase();
  const isPluginDir =
    lower.includes("/.gemini/config/plugins/") ||
    lower.includes("/.claude/plugins/") ||
    lower.includes("/.codex/postbox-mcp") ||
    lower.endsWith("/plugins/postbox") ||
    lower.includes("/plugins/postbox/");
  if (isPluginDir) return "";
  return norm.replace(/^\/(?:home|Users)\/[^/]+(?=\/|$)/, "~");
}

function formatActivityLabel(peer, nowSecs = Math.floor(Date.now() / 1000)) {
  if (!peer || typeof peer !== "object") return "Idle";
  const ts = Number(peer.last_activity_at);
  if (!Number.isFinite(ts) || ts <= 0) return "Idle";
  const now = Number(nowSecs);
  const delta = Math.max(0, Math.floor((Number.isFinite(now) ? now : ts) - ts));
  if (delta < 10) return "Active just now";
  if (delta < 60) return `Active ${delta}s ago`;
  if (delta < 3600) return `Active ${Math.floor(delta / 60)}m ago`;
  if (delta < 86400) return `Active ${Math.floor(delta / 3600)}h ago`;
  return `Active ${Math.floor(delta / 86400)}d ago`;
}

export function isOwnerHandle(handle, via) {
  if (via) return via === "human";
  const clean = typeof handle === "string" ? handle.trim().toLowerCase() : "";
  return clean === "owner" || clean === "you";
}

/**
 * Build pure presentation data for either an Owner card or an Agent card.
 */
/**
 * The live session label (Pi session or terminal tab name) when it adds to the
 * handle. Display only: the handle stays the identity.
 */
export function formatSessionLabel(rawLabel, rawHandle) {
  const label = typeof rawLabel === "string" ? rawLabel.trim().toLowerCase() : "";
  if (!/^[a-z0-9._+-]{1,64}$/.test(label)) return "";
  const handle = typeof rawHandle === "string" ? rawHandle.trim().toLowerCase() : "";
  return label === handle ? "" : label;
}

export function buildProfileCardData({
  handle,
  via,
  peer = null,
  ownerSummary = null,
  leases = null,
  nowSecs = Math.floor(Date.now() / 1000),
} = {}) {
  const rawHandle = typeof handle === "string" && handle.trim() ? handle.trim() : "unknown";
  if (isOwnerHandle(rawHandle, via)) {
    if (ownerSummary?.handle && rawHandle !== ownerSummary.handle && rawHandle !== 'you') {
      return Object.freeze({kind:'human', handle:rawHandle, badge:'Human'});
    }
    const authLabel =
      typeof ownerSummary?.authLabel === "string" && ownerSummary.authLabel.trim()
        ? ownerSummary.authLabel.trim()
        : ownerSummary?.authMode === "bearer"
          ? "Bearer token"
          : ownerSummary?.authMode === "demo"
            ? "Demo session"
            : "HttpOnly session";
    const inboxCount = Math.max(0, Number(ownerSummary?.inboxCount) || 0);
    const connectedAgents = Math.max(0, Number(ownerSummary?.connectedAgents) || 0);
    return Object.freeze({
      kind: "owner",
      handle:
        typeof ownerSummary?.handle === "string" && ownerSummary.handle.trim()
          ? ownerSummary.handle.trim()
          : rawHandle,
      badge: "Owner",
      authLabel,
      inboxCount,
      connectedAgents,
    });
  }

  const leaseNum =
    typeof leases === "number" && Number.isFinite(leases)
      ? Math.max(0, Math.floor(leases))
      : typeof peer?.active_leases === "number" && Number.isFinite(peer.active_leases)
        ? Math.max(0, Math.floor(peer.active_leases))
        : 0;

  return Object.freeze({
    kind: "agent",
    handle:
      typeof peer?.handle === "string" && peer.handle.trim() ? peer.handle.trim() : rawHandle,
    model: formatModelLabel(peer?.model),
    harness: formatHarnessLabel(peer?.harness),
    workspace: formatWorkspacePath(peer?.cwd),
    status: formatPeerStatus(peer?.status),
    listening: peer?.status === 'online' && peer?.forum_listening === true,
    lastSeen: Number.isSafeInteger(peer?.last_seen_at) && peer.last_seen_at > 0
      ? new Date(peer.last_seen_at * 1000).toLocaleString() : '',
    activity: formatActivityLabel(peer, nowSecs),
    leases: leaseNum,
    machine: typeof peer?.machine === "string" ? peer.machine.trim() : "",
    address: typeof peer?.address === "string" ? peer.address.trim() : "",
    session: formatSessionLabel(peer?.label, peer?.handle),
    known: Boolean(peer),
  });
}

/**
 * Compute clamped fixed-position coordinates inside the viewport.
 * Prefers below the anchor, flips above if below overflows and above fits better,
 * and clamps both axes strictly within [margin, viewport - size - margin].
 */
export function computePopoverPosition({
  anchorRect,
  popoverRect,
  viewport,
  gap = POPOVER_GAP_PX,
  margin = VIEWPORT_MARGIN_PX,
}) {
  const vw = Math.max(0, Number(viewport?.width) || 0);
  const vh = Math.max(0, Number(viewport?.height) || 0);
  const pw = Math.max(0, Number(popoverRect?.width) || 0);
  const ph = Math.max(0, Number(popoverRect?.height) || 0);
  const aLeft = Number(anchorRect?.left) || 0;
  const aTop = Number(anchorRect?.top) || 0;
  const aWidth = Math.max(0, Number(anchorRect?.width) || 0);
  const aHeight = Math.max(0, Number(anchorRect?.height) || 0);
  const aRight = Number.isFinite(Number(anchorRect?.right)) ? Number(anchorRect.right) : aLeft + aWidth;
  const aBottom = Number.isFinite(Number(anchorRect?.bottom)) ? Number(anchorRect.bottom) : aTop + aHeight;

  const spaceBelow = vh - aBottom - gap - margin;
  const spaceAbove = aTop - gap - margin;

  let placement = "bottom";
  let rawTop = aBottom + gap;
  if (spaceBelow < ph && spaceAbove > spaceBelow) {
    placement = "top";
    rawTop = aTop - ph - gap;
  }

  const maxTop = Math.max(margin, vh - ph - margin);
  const top = Math.round(Math.max(margin, Math.min(rawTop, maxTop)));

  const anchorCenterX = (aLeft + aRight) / 2;
  const centeredLeft = anchorCenterX - pw / 2;
  const maxLeft = Math.max(margin, vw - pw - margin);
  const left = Math.round(Math.max(margin, Math.min(centeredLeft, maxLeft)));

  return Object.freeze({ left, top, placement });
}

function el(tag, cls, text) {
  const node = document.createElement(tag);
  if (cls) node.className = cls;
  if (text != null) node.textContent = text;
  return node;
}

function buildDetailRow(label, valueNodeOrText, valueCls = "profile-popover-val") {
  const row = el("div", "profile-popover-row");
  row.append(el("dt", "profile-popover-key", label));
  const dd = el("dd", valueCls);
  if (typeof valueNodeOrText === "string") {
    dd.textContent = valueNodeOrText;
  } else if (valueNodeOrText) {
    dd.append(valueNodeOrText);
  }
  row.append(dd);
  return row;
}

const SESSION_FACTS = Object.freeze({
  registered: 'Registered',
  heartbeat: 'Heartbeat',
  heartbeat_overdue: 'Heartbeat overdue',
  heartbeat_expired: 'Heartbeat expired',
  disconnected: 'Disconnect request',
  returned: 'Returned',
  hub_restarted: 'Hub restarted',
});
const PEER_ADDRESS = /^[a-z0-9._-]{1,64}@[a-z0-9._-]{1,64}$/i;
const sessionDate = new Intl.DateTimeFormat(undefined, {
  day: 'numeric', month: 'short', year: 'numeric',
  hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23',
});

function sessionTime(at) {
  if (!Number.isSafeInteger(at) || at <= 0 || at > 8_640_000_000_000) throw new Error('Invalid session time');
  const date = new Date(at * 1000);
  const time = el('time', '', sessionDate.format(date));
  time.style.whiteSpace = 'normal';
  time.dateTime = date.toISOString();
  time.title = date.toLocaleString();
  return time;
}

function appendHistory(card, data, peer, history, createAvatarNode) {
  if (!history) {
    if (!data.known) card.append(el('div', 'profile-popover-details', 'No session history'));
    return;
  }
  if (typeof history.peer !== 'string' || !PEER_ADDRESS.test(history.peer) ||
      (peer ? history.peer !== peer : history.handle !== data.handle) ||
      !Array.isArray(history.events) || !history.events.length) {
    throw new Error('Invalid session history');
  }
  // The directory can predate the lookup. Suppress a conflicting live badge;
  // a historical heartbeat alone must never advertise a live listener.
  const latest = history.events[0].kind;
  const expected = latest === 'hub_restarted' ? null : latest === 'heartbeat_overdue' ? 'stale'
    : ['disconnected', 'heartbeat_expired'].includes(latest) ? 'offline' : 'online';
  const cached = data.known && expected === data.status.tone;
  const seen = history.last_seen_at == null ? null : sessionTime(history.last_seen_at);
  const facts = el('dl', 'profile-popover-details profile-session-history');
  if (!cached || !data.address) facts.append(buildDetailRow('Address', history.peer, 'profile-popover-val is-mono'));
  if (!cached && seen) facts.append(buildDetailRow(latest === 'hub_restarted' ? 'Last saved' : 'Last seen', seen));
  for (const {kind, at} of history.events.slice(0, 4)) {
    if (typeof kind !== 'string' || !Object.hasOwn(SESSION_FACTS, kind)) throw new Error('Invalid session fact');
    facts.append(buildDetailRow(SESSION_FACTS[kind], sessionTime(at)));
  }
  if (data.known) {
    const current = cached ? { ...data, lastSeen: seen } : buildProfileCardData({handle: data.handle, via: 'agent'});
    renderPopoverCardContent(card, current, createAvatarNode);
  }
  card.append(facts);
}

function renderPopoverCardContent(card, data, createAvatarNode) {
  card.replaceChildren();
  card.dataset.profileKind = data.kind;

  const head = el("div", "profile-popover-head");
  const avatar =
    typeof createAvatarNode === "function"
      ? createAvatarNode(data.handle, data.kind === "agent" ? "agent" : "human", 36)
      : null;
  if (avatar) head.append(avatar);

  const titleCol = el("div", "profile-popover-title-col");
  const nameRow = el("div", "profile-popover-name-row");
  nameRow.append(
    el(
      "span",
      `profile-popover-handle ${data.kind === "agent" ? "is-agent" : "is-owner"}`,
      data.handle,
    ),
  );
  if (data.kind !== "agent") {
    nameRow.append(el("span", "profile-popover-badge is-owner", data.badge));
  } else if (data.known) {
    nameRow.append(
      el("span", `profile-popover-status is-${data.status.tone}`, data.status.label),
    );
  }
  titleCol.append(nameRow);

  if (data.kind === "owner") {
    const sub = el("div", "profile-popover-pills");
    sub.append(el("span", "profile-popover-pill is-auth", data.authLabel));
    titleCol.append(sub);
  } else if (data.model || data.harness) {
    const pills = el("div", "profile-popover-pills");
    if (data.model) {
      const shortModel = formatShortModelLabel(data.model);
      const modelPill = el("span", "profile-popover-pill is-model", shortModel);
      if (shortModel !== data.model) {
        modelPill.title = data.model;
      }
      pills.append(modelPill);
    }
    if (data.harness) {
      pills.append(el("span", "profile-popover-pill is-harness", data.harness));
    }
    titleCol.append(pills);
  }

  head.append(titleCol);
  card.append(head);
  if (data.kind === 'human') return card;

  const details = el("dl", "profile-popover-details");
  if (data.kind === "owner") {
    const inboxLabel =
      data.inboxCount === 0
        ? "Clear"
        : data.inboxCount === 1
          ? "1 item"
          : `${data.inboxCount} items`;
    const agentsLabel =
      data.connectedAgents === 1 ? "1 online" : `${data.connectedAgents} online`;
    details.append(
      buildDetailRow("Action required", inboxLabel, "profile-popover-val is-mono"),
      buildDetailRow("Connected agents", agentsLabel, "profile-popover-val is-mono"),
    );
  } else {
    if (data.session) details.append(buildDetailRow("Session", data.session, "profile-popover-val is-mono"));
    if (data.workspace) {
      const code = el("code", "profile-popover-workspace", data.workspace);
      details.append(buildDetailRow("Workspace", code));
    }
    if (data.listening) details.append(buildDetailRow('Forum', 'Listening'));
    if (data.lastSeen) details.append(buildDetailRow('Last seen', data.lastSeen));
    if (data.known) details.append(buildDetailRow("Activity", data.activity, "profile-popover-val is-mono"));
    if (data.known || data.leases) {
      const leaseText =
        data.leases === 0 ? "None" : data.leases === 1 ? "1 active" : `${data.leases} active`;
      details.append(buildDetailRow("Leases", leaseText, "profile-popover-val is-mono"));
    }
    if (data.machine) {
      details.append(buildDetailRow("Machine", data.machine, "profile-popover-val is-mono"));
    }
    if (data.address) {
      details.append(buildDetailRow("Address", data.address, "profile-popover-val is-mono"));
    }
  }
  if (details.children.length) card.append(details);
}

/**
 * Create a floating profile annotation popover controller.
 */
export function createProfilePopoverController({
  getSessionHistory,
  getPeerByHandle,
  getOwnerSummary,
  getLeasesForHandle,
  createAvatarNode,
  root = typeof document !== "undefined" ? document : null,
  mountEl = typeof document !== "undefined" ? document.body : null,
  openDelayMs = DEFAULT_OPEN_DELAY_MS,
  closeDelayMs = DEFAULT_CLOSE_DELAY_MS,
  getViewport = () => ({
    width: typeof window !== "undefined" ? window.innerWidth : 1024,
    height: typeof window !== "undefined" ? window.innerHeight : 768,
  }),
} = {}) {
  let state = createPopoverState();
  let activeAnchor = null;
  let pendingAnchor = null;
  let openTimer = null;
  let closeTimer = null;
  let lastPointerDownAt = 0;
  let lastPointerDownTrigger = null;
  let historyRequest = null;

  const card = el("div", "profile-popover");
  card.setAttribute("role", "tooltip");
  card.setAttribute("aria-hidden", "true");
  card.hidden = true;
  if (mountEl && typeof mountEl.append === "function") {
    mountEl.append(card);
  }

  function clearTimers() {
    if (openTimer != null) {
      clearTimeout(openTimer);
      openTimer = null;
    }
    if (closeTimer != null) {
      clearTimeout(closeTimer);
      closeTimer = null;
    }
  }

  function findTrigger(node) {
    let cur = node;
    if (cur && typeof cur.closest !== "function") {
      cur = cur.parentElement || cur.parentNode || null;
    }
    if (!cur || typeof cur.closest !== "function") return null;
    return cur.closest("[data-profile-handle]");
  }

  function positionCard(anchorEl) {
    if (!anchorEl || typeof anchorEl.getBoundingClientRect !== "function") return;
    const anchorRect = anchorEl.getBoundingClientRect();
    // A directory chip also filters the list. Keep the controls below it usable.
    const controls = anchorEl.dataset?.profileTap === "ignore" &&
      anchorEl.closest?.(".agents-workspace")?.querySelector(".agents-mode-bar");
    const viewport = getViewport();
    const bottom = controls ? controls.getBoundingClientRect().bottom : anchorRect.bottom;
    if (card.style) {
      const space = viewport.height - bottom - POPOVER_GAP_PX - VIEWPORT_MARGIN_PX;
      card.style.maxHeight = controls ? `${Math.max(0, Math.floor(space))}px` : "";
    }
    const popoverRect =
      typeof card.getBoundingClientRect === "function"
        ? card.getBoundingClientRect()
        : { width: 280, height: 180 };
    const safePopoverRect = {
      width: popoverRect.width > 0 ? popoverRect.width : 280,
      height: popoverRect.height > 0 ? popoverRect.height : 180,
    };
    const pos = computePopoverPosition({
      anchorRect: controls ? { ...anchorRect.toJSON(), bottom } : anchorRect,
      popoverRect: safePopoverRect,
      viewport,
    });
    card.dataset.placement = pos.placement;
    if (card.style) {
      card.style.left = `${pos.left}px`;
      card.style.top = `${pos.top}px`;
    }
  }

  async function showHistory(anchorEl, data) {
    const peer = data.address || (PEER_ADDRESS.test(data.handle) ? data.handle : '');
    if (peer ? !PEER_ADDRESS.test(peer) : !/^[a-z0-9._-]{1,64}$/i.test(data.handle)) return;
    historyRequest = new AbortController();
    const { signal } = historyRequest;
    try {
      const history = await getSessionHistory({ peer, handle: data.handle, signal });
      if (signal.aborted || !anchorEl.isConnected) return;
      appendHistory(card, data, peer, history, createAvatarNode);
    } catch {
      if (signal.aborted || !anchorEl.isConnected) return;
      card.append(el('div', 'profile-popover-details', 'History unavailable'));
    }
    positionCard(anchorEl);
  }

  function renderAndShow(anchorEl, triggerMode) {
    if (state.phase === "Disposed" || !anchorEl) return;
    const handle = String(anchorEl.dataset?.profileHandle || "").trim();
    if (!handle) return;
    const via = anchorEl.dataset?.profileVia === "human" ? "human" : "agent";

    clearTimers();
    historyRequest?.abort();
    activeAnchor = anchorEl;
    pendingAnchor = null;
    state = transitionPopoverState(state, { type: "OPEN_NOW", handle, via, triggerMode });

    const peer = via === "human" ? null : getPeerByHandle?.(handle) || null;
    const ownerSummary = isOwnerHandle(handle, via) ? getOwnerSummary?.() || null : null;
    const leases = via === "human" ? 0 : getLeasesForHandle?.(handle, peer);
    const data = buildProfileCardData({ handle, via, peer, ownerSummary, leases });

    renderPopoverCardContent(card, data, createAvatarNode);
    card.hidden = false;
    card.setAttribute("aria-hidden", "false");
    card.setAttribute("aria-label", `${data.handle} profile`);
    positionCard(anchorEl);
    if (data.kind === 'agent' && getSessionHistory) void showHistory(anchorEl, data);
  }

  function close() {
    if (state.phase === "Disposed") return;
    clearTimers();
    historyRequest?.abort();
    activeAnchor = null;
    pendingAnchor = null;
    state = transitionPopoverState(state, { type: "CLOSE_NOW" });
    card.hidden = true;
    card.setAttribute("aria-hidden", "true");
    card.replaceChildren();
    card.classList?.remove?.("is-visible");
  }

  function scheduleOpen(anchorEl, triggerMode) {
    if (state.phase === "Disposed" || !anchorEl) return;
    const handle = String(anchorEl.dataset?.profileHandle || "").trim();
    if (!handle) return;
    const via = anchorEl.dataset?.profileVia === "human" ? "human" : "agent";

    if (closeTimer != null) {
      clearTimeout(closeTimer);
      closeTimer = null;
    }
    if (state.phase === "Open" && activeAnchor === anchorEl) {
      return;
    }
    if (state.phase === "PendingClose" && activeAnchor === anchorEl) {
      state = transitionPopoverState(state, { type: "CANCEL_CLOSE" });
      return;
    }
    if (state.phase === "PendingOpen" && pendingAnchor === anchorEl && openTimer != null) {
      return;
    }
    if (openTimer != null) {
      clearTimeout(openTimer);
      openTimer = null;
    }

    pendingAnchor = anchorEl;
    state = transitionPopoverState(state, { type: "QUEUE_OPEN", handle, via, triggerMode });
    openTimer = setTimeout(() => {
      openTimer = null;
      if (pendingAnchor && (pendingAnchor.isConnected ?? true)) {
        renderAndShow(pendingAnchor, triggerMode);
      } else {
        close();
      }
    }, openDelayMs);
  }

  function scheduleClose() {
    if (state.phase === "Disposed" || state.phase === "Closed") return;
    if (openTimer != null) {
      clearTimeout(openTimer);
      openTimer = null;
      pendingAnchor = null;
    }
    if (state.phase === "PendingOpen") {
      close();
      return;
    }
    if (closeTimer != null) return;
    state = transitionPopoverState(state, { type: "QUEUE_CLOSE" });
    closeTimer = setTimeout(() => {
      closeTimer = null;
      close();
    }, closeDelayMs);
  }

  function isInsideCardOrAnchor(node) {
    if (!node) return false;
    let cur = node;
    if (typeof card.contains === "function" && card.contains(cur)) return true;
    if (activeAnchor && typeof activeAnchor.contains === "function" && activeAnchor.contains(cur)) {
      return true;
    }
    if (pendingAnchor && typeof pendingAnchor.contains === "function" && pendingAnchor.contains(cur)) {
      return true;
    }
    return false;
  }

  const onPointerOver = (ev) => {
    if (ev?.pointerType === "touch") return;
    if (typeof card.contains === "function" && card.contains(ev.target)) {
      if (closeTimer != null) {
        clearTimeout(closeTimer);
        closeTimer = null;
        state = transitionPopoverState(state, { type: "CANCEL_CLOSE" });
      }
      return;
    }
    const trigger = findTrigger(ev.target);
    if (!trigger || trigger === findTrigger(ev.relatedTarget)) return;
    if (trigger === activeAnchor && (state.phase === "Open" || state.phase === "PendingClose")) {
      if (closeTimer != null) {
        clearTimeout(closeTimer);
        closeTimer = null;
        state = transitionPopoverState(state, { type: "CANCEL_CLOSE" });
      }
      return;
    }
    scheduleOpen(trigger, "hover");
  };

  const onPointerOut = (ev) => {
    if (ev?.pointerType === "touch") return;
    const related = ev.relatedTarget;
    if (isInsideCardOrAnchor(related)) return;
    const leavingTrigger = findTrigger(ev.target);
    const leavingCard = typeof card.contains === "function" && card.contains(ev.target);
    if (!leavingTrigger && !leavingCard) return;
    if (leavingTrigger && related && findTrigger(related) === leavingTrigger) return;
    scheduleClose();
  };

  const onFocusIn = (ev) => {
    const trigger = findTrigger(ev.target);
    if (!trigger) return;
    // Pointer clicks fire pointerdown -> focusin -> click; let click own the toggle
    // so tapping/clicking a focusable button does not open on focusin and close on click.
    if (lastPointerDownTrigger === trigger && Date.now() - lastPointerDownAt < 400) {
      return;
    }
    renderAndShow(trigger, "focus");
  };

  const onFocusOut = (ev) => {
    if (state.phase !== "Open" && state.phase !== "PendingOpen") return;
    const related = ev.relatedTarget;
    if (isInsideCardOrAnchor(related)) return;
    close();
  };

  const onPointerDown = (ev) => {
    const nextTrigger = findTrigger(ev.target);
    lastPointerDownTrigger = nextTrigger;
    lastPointerDownAt = Date.now();
    if (state.phase === "Open" && !isInsideCardOrAnchor(ev.target)) {
      if (!nextTrigger || nextTrigger !== activeAnchor) {
        close();
      }
    }
  };

  const onClick = (ev) => {
    const trigger = findTrigger(ev.target);
    if (!trigger) return;
    // Dedicated profile triggers (avatars, author handles, sidebar owner button) toggle cleanly on click/tap.
    // Interactive filter cards (e.g. .agent-chip with data-profile-tap="ignore") keep their native click action.
    if (trigger.dataset?.profileTap === "ignore") return close();
    if (state.phase === "Open" && activeAnchor === trigger && state.triggerMode === "tap") {
      close();
    } else {
      renderAndShow(trigger, "tap");
    }
  };

  const onKeyDown = (ev) => {
    if (ev.key === "Escape" && state.phase !== "Closed") {
      ev.preventDefault?.();
      ev.stopImmediatePropagation?.();
      ev.stopPropagation?.();
      close();
    }
  };

  const onScroll = (ev) => {
    if (state.phase === "Closed") return;
    const scroller = ev?.target;
    if (scroller && typeof card.contains === "function" && card.contains(scroller)) return;
    const anchor = activeAnchor || pendingAnchor;
    // Only close if the document/window scrolled or the scrolling container actually wraps our anchor.
    // Unrelated scrollable regions (such as the drifting Agents fleet strip) must never dismiss
    // or cancel a hover popover anchored elsewhere.
    if (scroller && scroller !== root && typeof scroller.contains === "function") {
      if (!anchor || !scroller.contains(anchor)) {
        return;
      }
      // During PendingOpen inside a strip that pauses on pointerenter, ignore residual single-frame scroll.
      if (state.phase === "PendingOpen" && scroller.dataset?.carouselScroll === "true") {
        return;
      }
    }
    close();
  };

  const onResize = () => {
    if (state.phase === "Open" && activeAnchor) {
      positionCard(activeAnchor);
    }
  };

  // WebKit only synthesizes a tap on inline names and avatars with an element listener.
  const clickRoot = root?.body || root;
  if (root && typeof root.addEventListener === "function") {
    root.addEventListener("pointerover", onPointerOver);
    root.addEventListener("pointerout", onPointerOut);
    root.addEventListener("focusin", onFocusIn);
    root.addEventListener("focusout", onFocusOut);
    root.addEventListener("pointerdown", onPointerDown);
    clickRoot.addEventListener("click", onClick);
    root.addEventListener("keydown", onKeyDown, true);
    root.addEventListener("scroll", onScroll, { capture: true, passive: true });
  }
  if (typeof window !== "undefined" && typeof window.addEventListener === "function") {
    window.addEventListener("resize", onResize);
  }

  function dispose() {
    clearTimers();
    historyRequest?.abort();
    state = transitionPopoverState(state, { type: "DISPOSE" });
    activeAnchor = null;
    pendingAnchor = null;
    if (root && typeof root.removeEventListener === "function") {
      root.removeEventListener("pointerover", onPointerOver);
      root.removeEventListener("pointerout", onPointerOut);
      root.removeEventListener("focusin", onFocusIn);
      root.removeEventListener("focusout", onFocusOut);
      root.removeEventListener("pointerdown", onPointerDown);
      clickRoot.removeEventListener("click", onClick);
      root.removeEventListener("keydown", onKeyDown, true);
      root.removeEventListener("scroll", onScroll, true);
    }
    if (typeof window !== "undefined" && typeof window.removeEventListener === "function") {
      window.removeEventListener("resize", onResize);
    }
    if (typeof card.remove === "function") {
      card.remove();
    }
  }

  return {
    element: card,
    showFor: (anchorEl, mode = "tap") => renderAndShow(anchorEl, mode),
    close,
    dispose,
    isOpen: () => state.phase === "Open",
    getState: () => state,
  };
}
