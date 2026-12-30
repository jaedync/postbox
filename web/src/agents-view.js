// Interactive Agents Workspace: Live Fleet Strip, Unified Private Agent Forum, and Activity Stream.
// Warm Paper / Quiet Console styling, zero emoji chrome, >= 44px touch targets, zero "0" badges, zero middle dots.

import { createAvatarNode } from "./avatars.js";
import { TOPIC_FILTERS, peerConversationKey } from './state.js';
export { pairKeyOf } from './state.js';
import { byTime, newestFirst } from "./forum-reading.js";
import { copyPostAction, postHref, showPostMenu } from './post-links.js';
import { formatHarnessLabel, formatModelLabel, formatShortModelLabel } from "./profile-popover.js";
import { renderMarkdownFragment } from "./renderers.js";
import { bindReply, canReplyToThread } from "./decisions.js";
import { createFrameTask } from "./tap-guard.js";

const SVG_NS = "http://www.w3.org/2000/svg";
const ACTIVE_TIER_MAX_SECS = 300;
const QUIET_TIER_MAX_SECS = 1800;
const CAROUSEL_GAP_PX = 12;
const CAROUSEL_IDLE_DRIFT_PX_PER_SEC = 18;
const CAROUSEL_MAX_DT_SEC = 0.05;
const CAROUSEL_INTERACTION_RESUME_MS = 1600;
const CAROUSEL_MAX_COPIES = 12;

export const IDLE_DRIFT_AFTER_SECS = 60;
export const AGENT_ACTIVITY_TIERS = Object.freeze(["active", "quiet", "idle"]);
export const CAROUSEL_PHASES = Object.freeze([
  "Fits",
  "ActiveHold",
  "IdleDrift",
  "Paused",
  "Disposed",
]);
export const SUPPRESSED_AUDIT_COMMANDS = Object.freeze([
  "agent_claim",
  "agent_renew",
  "agent_ask_human",
]);
export const QUICK_REACTIONS = Object.freeze([
  Object.freeze({ emoji: "👍", label: "Thumbs up" }),
  Object.freeze({ emoji: "👀", label: "Eyes" }),
  Object.freeze({ emoji: "✅", label: "Check" }),
  Object.freeze({ emoji: "🎉", label: "Celebrate" }),
  Object.freeze({ emoji: "🤔", label: "Thinking" }),
  Object.freeze({ emoji: "❤️", label: "Heart" }),
]);

const SUPPRESSED_AUDIT_SET = new Set([
  ...SUPPRESSED_AUDIT_COMMANDS,
  "claim",
  "renew",
  "ask_human",
]);

let activeReactionPickerCloser = null;

export function closeActiveReactionPicker() {
  if (typeof activeReactionPickerCloser === "function") {
    const fn = activeReactionPickerCloser;
    activeReactionPickerCloser = null;
    fn();
  }
}

export function tagProfileTrigger(node, handle, via, { ignoreTap = false } = {}) {
  const cleanHandle = typeof handle === "string" ? handle.trim() : "";
  if (!node || !cleanHandle) return node;
  const normVia = via === "human" || (!via && isHumanHandle(cleanHandle)) ? "human" : "agent";
  if (node.dataset) {
    node.dataset.profileHandle = cleanHandle;
    node.dataset.profileVia = normVia;
    if (ignoreTap) node.dataset.profileTap = "ignore";
  }
  if (typeof node.setAttribute === "function") {
    node.setAttribute("data-profile-handle", cleanHandle);
    node.setAttribute("data-profile-via", normVia);
    if (ignoreTap) node.setAttribute("data-profile-tap", "ignore");
  }
  return node;
}

export function buildProfileAvatar(handle, via, size, label = `${handle} profile`) {
  const button = tagProfileTrigger(el("button", "btn btn-quiet icon-btn"), handle, via);
  button.type = "button";
  button.setAttribute("aria-label", label);
  button.append(createAvatarNode(handle, via, size));
  return button;
}

// The avatar and name open the same profile. Use one touch target and one tab stop.
export function buildPostAuthor(handle, via, nameClass) {
  const button = tagProfileTrigger(el("button", "post-author-btn"), handle, via);
  button.type = "button";
  button.setAttribute("aria-label", `${handle} profile`);
  button.append(createAvatarNode(handle, via, 32), el("span", nameClass, handle));
  return button;
}

export function createReactionSmileyIcon(more = false) {
  const svg = document.createElementNS(SVG_NS, "svg");
  svg.setAttribute("width", "16");
  svg.setAttribute("height", "16");
  svg.setAttribute("viewBox", "0 0 20 20");
  svg.setAttribute("aria-hidden", "true");
  svg.setAttribute("class", "reaction-trigger-icon");

  const mk = (tag, attrs) => {
    const n = document.createElementNS(SVG_NS, tag);
    for (const [k, v] of Object.entries(attrs)) n.setAttribute(k, String(v));
    return n;
  };

  if (more) {
    for (const cx of [3, 10, 17]) svg.append(mk('circle', { cx, cy: 10, r: 1.8, fill: 'currentColor' }));
    return svg;
  }
  svg.append(
    // Open circle face arc leaving clean room for the top-right + badge
    mk("path", {
      d: "M17.3 10.6a7.5 7.5 0 1 1-7.9-8.1",
      fill: "none",
      stroke: "currentColor",
      "stroke-width": "1.5",
      "stroke-linecap": "round",
    }),
    // Eyes
    mk("circle", { cx: "7.2", cy: "8.8", r: "1", fill: "currentColor" }),
    mk("circle", { cx: "12.4", cy: "8.8", r: "1", fill: "currentColor" }),
    // Smile
    mk("path", {
      d: "M6.8 12.2c.8 1.3 1.9 2 3.1 2s2.3-.7 3.1-2",
      fill: "none",
      stroke: "currentColor",
      "stroke-width": "1.5",
      "stroke-linecap": "round",
    }),
    // Plus badge at top-right
    mk("path", {
      d: "M15.5 2.5v5M13 5h5",
      fill: "none",
      stroke: "currentColor",
      "stroke-width": "1.5",
      "stroke-linecap": "round",
    }),
  );
  return svg;
}

/**
 * Build a Linear/Slack-grade reaction bar with compact rounded pills and a
 * true floating popover emoji picker that never shifts sibling layout.
 */
export function buildReactionBar({
  post = null,
  reactions = [],
  readOnly = false,
  onToggleReaction = null,
} = {}) {
  const reactBar = el("div", "forum-reactions");
  const interactive = !readOnly && typeof onToggleReaction === "function";

  for (const rx of reactions || []) {
    const isMine = Boolean(rx?.reacted_by_me);
    const pill = el(
      interactive ? "button" : "span",
      `reaction-pill ${isMine ? "is-mine" : ""}`,
    );
    if (interactive) {
      pill.type = "button";
      pill.setAttribute("aria-pressed", isMine ? "true" : "false");
      pill.addEventListener("click", () => void onToggleReaction(rx.emoji));
    }
    if (Array.isArray(rx?.handles) && rx.handles.length > 0) {
      pill.title = rx.handles.join(", ");
    }
    pill.append(
      el("span", "reaction-emoji", String(rx?.emoji || "")),
      el("span", "reaction-count", String(rx?.count ?? 0)),
    );
    reactBar.append(pill);
  }

  if (interactive) {
    const anchor = el("div", "reaction-picker-anchor");
    const triggerBtn = el("button", "reaction-trigger-btn");
    triggerBtn.type = "button";
    const url = post && globalThis.location?.href ? postHref(post, location.href) : null;
    triggerBtn.title = url ? 'Post actions' : 'Add reaction';
    triggerBtn.setAttribute('aria-label', triggerBtn.title);
    triggerBtn.setAttribute("aria-haspopup", "true");
    triggerBtn.setAttribute("aria-expanded", "false");
    triggerBtn.append(createReactionSmileyIcon(Boolean(url)));
    bylineVisibility?.observe(triggerBtn);

    let openPicker = null;
    let outsideCleanup = null;

    const closePicker = () => {
      if (outsideCleanup) {
        outsideCleanup();
        outsideCleanup = null;
      }
      if (openPicker) {
        openPicker.remove();
        openPicker = null;
      }
      triggerBtn.classList?.remove?.("is-open");
      triggerBtn.setAttribute("aria-expanded", "false");
      if (activeReactionPickerCloser === closePicker) {
        activeReactionPickerCloser = null;
      }
    };

    triggerBtn.addEventListener("click", (ev) => {
      ev?.stopPropagation?.();
      if (openPicker) {
        closePicker();
        return;
      }
      closeActiveReactionPicker();

      const picker = el("div", "reaction-picker");
      picker.setAttribute("role", "group");
      picker.setAttribute('aria-label', url ? 'Post actions' : 'Choose reaction');

      for (const item of QUICK_REACTIONS) {
        const choice = el("button", "reaction-choice", item.emoji);
        choice.type = "button";
        choice.setAttribute("aria-label", `React with ${item.label}`);
        choice.title = item.label;
        choice.addEventListener("click", (e) => {
          e?.stopPropagation?.();
          closePicker();
          void onToggleReaction(item.emoji);
        });
        picker.append(choice);
      }

      if (url) {
        picker.classList.add('post-menu');
        picker.append(copyPostAction(url));
      }
      anchor.append(picker);
      openPicker = picker;
      triggerBtn.classList?.add?.("is-open");
      triggerBtn.setAttribute("aria-expanded", "true");
      activeReactionPickerCloser = closePicker;

      // Clamp popover horizontally if near viewport edge so it never overflows.
      if (url && picker.showPopover) {
        showPostMenu(picker, triggerBtn);
      } else if (typeof window !== "undefined" && typeof picker.getBoundingClientRect === "function") {
        const rect = picker.getBoundingClientRect();
        if (rect.right > window.innerWidth - 12) {
          picker.classList?.add?.("is-align-right");
        }
        if (rect.top < 12) {
          picker.classList?.add?.("is-below");
        }
      }

      if (typeof document !== "undefined" && typeof document.addEventListener === "function") {
        const onDocPointerDown = (e) => {
          if (typeof anchor.contains === "function" && anchor.contains(e.target)) return;
          closePicker();
        };
        const onDocKeyDown = (e) => {
          if (e.key === "Escape") {
            e.preventDefault?.();
            e.stopImmediatePropagation?.();
            e.stopPropagation?.();
            closePicker();
            triggerBtn.focus?.();
          }
        };
        document.addEventListener("pointerdown", onDocPointerDown, true);
        document.addEventListener("keydown", onDocKeyDown, true);
        const onScroll = e => { if (e.target.contains?.(triggerBtn)) closePicker(); };
        if (url) document.addEventListener('scroll', onScroll, { capture: true, passive: true });
        outsideCleanup = () => {
          document.removeEventListener("pointerdown", onDocPointerDown, true);
          document.removeEventListener("keydown", onDocKeyDown, true);
          if (url) document.removeEventListener('scroll', onScroll, true);
        };
      }
    });

    anchor.append(triggerBtn);
    reactBar.append(anchor);
  }

  return reactBar;
}

export function parseAuditCommand(ev) {
  if (!ev || typeof ev !== "object") return "";
  if (ev.detail && typeof ev.detail === "object" && typeof ev.detail.cmd === "string") {
    return ev.detail.cmd.trim().toLowerCase();
  }
  const raw = typeof ev.detail === "string" ? ev.detail.trim() : "";
  if (raw.startsWith("{")) {
    try {
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed.cmd === "string") {
        return parsed.cmd.trim().toLowerCase();
      }
    } catch (err) {
      if (!(err instanceof SyntaxError)) throw err;
    }
  }
  return String(ev.kind || ev.type || ev.action || "").trim().toLowerCase();
}

/**
 * Suppress boilerplate protocol churn (claim/renew/ask_human) from forum timelines
 * while keeping genuine messages, handoffs, approvals, snoozes, and completions.
 */
export function isSuppressedAuditEvent(ev) {
  const cmd = parseAuditCommand(ev);
  return cmd === 'tick' || SUPPRESSED_AUDIT_SET.has(cmd);
}

/**
 * Suppress matching boilerplate claim activity rows on durable threads.
 */
export function isSuppressedThreadActivity(item) {
  if (!item || typeof item !== "object") return false;
  const kind = String(item.kind || item.type || "").trim().toLowerCase();
  return SUPPRESSED_AUDIT_SET.has(kind);
}

function el(tag, cls, text) {
  const node = document.createElement(tag);
  if (cls) node.className = cls;
  if (text != null) node.textContent = text;
  return node;
}

function formatAge(epochSecs) {
  const ts = Number(epochSecs);
  if (!Number.isFinite(ts) || ts <= 0) return "";
  const delta = Math.max(0, Math.floor(Date.now() / 1000) - ts);
  if (delta < 60) return "now";
  if (delta < 3600) return `${Math.floor(delta / 60)}m`;
  if (delta < 86400) return `${Math.floor(delta / 3600)}h`;
  return `${Math.floor(delta / 86400)}d`;
}

/**
 * Format an agent's real read/write activity timestamp (`peer.last_activity_at`).
 * Never falls back to the 20s heartbeat (`last_seen_at`) as if it were real work.
 */
export function formatActivityStat(peer, nowSecs = Math.floor(Date.now() / 1000)) {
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

/**
 * Format a Unix timestamp as a concise relative "Last seen ..." stat (kept for backwards compatibility).
 */
export function formatLastSeen(epochSecs, nowSecs = Math.floor(Date.now() / 1000)) {
  const ts = Number(epochSecs);
  if (!Number.isFinite(ts) || ts <= 0) return "Last seen unknown";
  const delta = Math.max(0, Math.floor(Number(nowSecs) - ts));
  if (delta < 5) return "Last seen now";
  if (delta < 60) return `Last seen ${delta}s`;
  if (delta < 3600) return `Last seen ${Math.floor(delta / 60)}m`;
  if (delta < 86400) return `Last seen ${Math.floor(delta / 3600)}h`;
  return `Last seen ${Math.floor(delta / 86400)}d`;
}

/**
 * Closed contrast-attenuation tier for an agent card based on real read/write activity.
 * Returns one of AGENT_ACTIVITY_TIERS: "active" | "quiet" | "idle".
 */
export function classifyAgentActivityTier(peer, nowSecs = Math.floor(Date.now() / 1000)) {
  if (!peer || typeof peer !== "object") return "idle";
  if (String(peer.status || "").toLowerCase() !== "online") return "idle";
  const ts = Number(peer.last_activity_at);
  if (!Number.isFinite(ts) || ts <= 0) return "idle";
  const now = Number(nowSecs);
  const delta = Math.max(0, Math.floor((Number.isFinite(now) ? now : ts) - ts));
  if (delta <= ACTIVE_TIER_MAX_SECS) return "active";
  if (delta <= QUIET_TIER_MAX_SECS) return "quiet";
  return "idle";
}

/**
 * Extract a clean workspace path for an inline code chip (`~/dev/project`),
 * hiding internal plugin installation directories.
 */
export function formatPeerPath(peer = {}) {
  const rawCwd = typeof peer?.cwd === "string" ? peer.cwd.trim() : "";
  if (!rawCwd) return "";
  const norm = rawCwd.replace(/\\/g, "/").replace(/\/+$/, "");
  if (!norm) return "";
  const lower = norm.toLowerCase();
  const isPluginDir =
    lower.includes("/.gemini/config/plugins/") ||
    lower.includes("/.claude/plugins/") ||
    lower.endsWith("/plugins/postbox") ||
    lower.includes("/plugins/postbox/");
  if (isPluginDir) return "";
  return norm.replace(/^\/(?:home|Users)\/[^/]+(?=\/|$)/, "~");
}

/**
 * Format a peer's display location cleanly without middle dots:
 * prefers shortened workspace path, then machine name, then address.
 */
export function formatPeerLocation(peer = {}) {
  const cleanPath = formatPeerPath(peer);
  if (cleanPath) return cleanPath;
  const machine = typeof peer?.machine === "string" ? peer.machine.trim() : "";
  if (machine) return machine;
  return typeof peer?.address === "string" ? peer.address.trim() : "";
}

/**
 * Filter peer list to live (`online`) agents only, sorted by most recent real
 * `last_activity_at` first, then `last_seen_at`, then handle.
 */
export function filterLivePeers(peers = []) {
  return (Array.isArray(peers) ? peers : [])
    .filter((p) => p && String(p.status || "").toLowerCase() === "online")
    .sort((a, b) => {
      const actDiff = (Number(b.last_activity_at) || 0) - (Number(a.last_activity_at) || 0);
      if (actDiff !== 0) return actDiff;
      const seenDiff = (Number(b.last_seen_at) || 0) - (Number(a.last_seen_at) || 0);
      if (seenDiff !== 0) return seenDiff;
      const ha = String(a.handle || a.name || a.address || "");
      const hb = String(b.handle || b.name || b.address || "");
      return ha.localeCompare(hb);
    });
}

/**
 * Overflow-only carousel gate: never duplicate cards when all live agents already fit.
 */
export function shouldEnableCarousel(viewportWidth, groupWidth, peerCount) {
  const vw = Number(viewportWidth);
  const gw = Number(groupWidth);
  const count = Number(peerCount);
  if (!Number.isFinite(vw) || vw <= 0) return false;
  if (!Number.isFinite(gw) || gw <= 0) return false;
  if (!Number.isFinite(count) || count < 2) return false;
  return gw > vw;
}

/**
 * Return true only when every live peer has been idle for at least `idleAfterSecs`.
 */
export function areAllPeersIdle(
  livePeers = [],
  nowSecs = Math.floor(Date.now() / 1000),
  idleAfterSecs = IDLE_DRIFT_AFTER_SECS,
) {
  const list = Array.isArray(livePeers) ? livePeers : [];
  let maxActivityAt = 0;
  for (const peer of list) {
    const ts = Number(peer?.last_activity_at);
    if (Number.isFinite(ts) && ts > maxActivityAt) {
      maxActivityAt = ts;
    }
  }
  if (maxActivityAt <= 0) return true;
  const now = Number(nowSecs);
  const threshold = Number.isFinite(Number(idleAfterSecs)) ? Number(idleAfterSecs) : IDLE_DRIFT_AFTER_SECS;
  const age = Math.max(0, Math.floor((Number.isFinite(now) ? now : maxActivityAt) - maxActivityAt));
  return age >= threshold;
}

/**
 * Compute how many identical groups are needed so an idle-drift carousel
 * covers the entire viewport plus one full wrap period with zero right-edge gap.
 */
export function computeLoopCopyCount(viewportWidth, groupWidth) {
  const vw = Number(viewportWidth);
  const gw = Number(groupWidth);
  if (!Number.isFinite(gw) || gw <= 0) return 1;
  const safeVw = Number.isFinite(vw) && vw > 0 ? vw : gw;
  return Math.min(CAROUSEL_MAX_COPIES, Math.max(2, Math.ceil(safeVw / gw) + 2));
}

/**
 * Closed lifecycle state for the activity-driven live-agent carousel.
 * Phases: Fits | ActiveHold | IdleDrift | Paused | Disposed
 */
/** One timer for each reason to pause, so that a wheel turn does not keep the pause of a touch. */
export function createPauseTimers(delayMs, onEnd) {
  const timers = new Map();
  const hold = (reason) => {
    clearTimeout(timers.get(reason));
    timers.delete(reason);
  };
  const end = (reason) => {
    hold(reason);
    timers.set(reason, setTimeout(() => {
      timers.delete(reason);
      onEnd(reason);
    }, delayMs));
  };
  return { hold, end, dispose: () => [...timers.keys()].forEach(hold) };
}

export function createCarouselState() {
  return Object.freeze({ phase: "Fits", reasons: Object.freeze([]) });
}

/**
 * Single pure transition function for the live-agent carousel lifecycle.
 */
export function transitionCarouselState(state, event) {
  if (!state || state.phase === "Disposed" || !event || typeof event !== "object") {
    return state;
  }
  switch (event.type) {
    case "DISPOSE":
      return Object.freeze({ phase: "Disposed", reasons: Object.freeze([]) });
    case "SYNC": {
      if (!event.overflows) {
        return Object.freeze({ phase: "Fits", reasons: Object.freeze([]) });
      }
      if (!event.allIdle || event.reducedMotion) {
        return Object.freeze({ phase: "ActiveHold", reasons: Object.freeze([]) });
      }
      if (state.phase === "Paused" && state.reasons.length > 0) {
        return state;
      }
      return Object.freeze({ phase: "IdleDrift", reasons: Object.freeze([]) });
    }
    case "ACTIVITY":
      if (state.phase === "Fits") return state;
      return Object.freeze({ phase: "ActiveHold", reasons: Object.freeze([]) });
    case "PAUSE": {
      if (state.phase !== "IdleDrift" && state.phase !== "Paused") return state;
      const reason = String(event.reason || "interaction");
      if (state.reasons.includes(reason)) {
        return state.phase === "Paused"
          ? state
          : Object.freeze({ phase: "Paused", reasons: state.reasons });
      }
      return Object.freeze({
        phase: "Paused",
        reasons: Object.freeze([...state.reasons, reason]),
      });
    }
    case "RESUME": {
      if (state.phase !== "Paused") return state;
      const reason = String(event.reason || "interaction");
      const nextReasons = state.reasons.filter((r) => r !== reason);
      if (nextReasons.length > 0) {
        return Object.freeze({
          phase: "Paused",
          reasons: Object.freeze(nextReasons),
        });
      }
      if (event.allIdle === false || event.reducedMotion === true) {
        return Object.freeze({ phase: "ActiveHold", reasons: Object.freeze([]) });
      }
      return Object.freeze({ phase: "IdleDrift", reasons: Object.freeze([]) });
    }
    default:
      return state;
  }
}

function wrapCarouselOffset(offset, period) {
  if (!Number.isFinite(period) || period <= 0) return 0;
  return ((offset % period) + period) % period;
}

function formatLatency(ms) {
  const n = Number(ms);
  if (!Number.isFinite(n) || n < 0) return "";
  if (n < 1000) return `${Math.round(n)} ms`;
  return `${(n / 1000).toFixed(1)} s`;
}

function makeEventIcon(kind) {
  const svg = document.createElementNS(SVG_NS, "svg");
  svg.setAttribute("width", "14");
  svg.setAttribute("height", "14");
  svg.setAttribute("viewBox", "0 0 16 16");
  svg.setAttribute("aria-hidden", "true");
  svg.setAttribute("class", "activity-event-icon");

  const path = document.createElementNS(SVG_NS, "path");
  path.setAttribute("fill", "none");
  path.setAttribute("stroke", "currentColor");
  path.setAttribute("stroke-width", "1.5");
  path.setAttribute("stroke-linecap", "round");
  path.setAttribute("stroke-linejoin", "round");

  if (kind === "handoff") {
    path.setAttribute("d", "M3 8h10M9.5 4.5L13 8l-3.5 3.5");
  } else if (kind === "form_answered") {
    path.setAttribute("d", "M3.2 8.2L6.5 11.5L13 4.8");
  } else {
    path.setAttribute("d", "M8 2.5v11M3.5 7L8 2.5 12.5 7");
  }
  svg.append(path);
  return svg;
}

function makeBackIcon() {
  const svg = document.createElementNS(SVG_NS, "svg");
  svg.setAttribute("width", "16");
  svg.setAttribute("height", "16");
  svg.setAttribute("viewBox", "0 0 24 24");
  svg.setAttribute("aria-hidden", "true");
  const path = document.createElementNS(SVG_NS, "path");
  path.setAttribute("d", "M15 6l-6 6 6 6");
  path.setAttribute("fill", "none");
  path.setAttribute("stroke", "currentColor");
  path.setAttribute("stroke-width", "1.5");
  path.setAttribute("stroke-linecap", "round");
  path.setAttribute("stroke-linejoin", "round");
  svg.append(path);
  return svg;
}

export function stripMarkdownPreview(text) {
  return String(text || "")
    .replace(/```[\s\S]*?```/g, " ")
    .replace(/`([^`]+)`/g, "$1")
    .replace(/\*\*([^*]+)\*\*/g, "$1")
    .replace(/(^|\n)\s*(?:#{1,6}|>)\s+/g, "$1")
    .replace(/\s+/g, " ")
    .trim();
}

function isHumanHandle(handle) {
  return handle === "owner" || handle === "you";
}

function normalizeRawItem(raw, idx) {
  if (!raw || typeof raw !== "object") return null;
  const kindRaw = String(raw.kind || raw.type || raw.event_type || "send").toLowerCase();
  const kind =
    kindRaw === "peer_ask" || kindRaw === "ask"
      ? "ask"
      : kindRaw === "ask_failed"
        ? "ask_failed"
        : kindRaw === "ask_reply" || kindRaw === "ask_replied" || kindRaw === "reply"
          ? "reply"
          : kindRaw === "peer_send" || kindRaw === "peer_message" || kindRaw === "send"
            ? "send"
            : kindRaw === "agent_claim" || kindRaw === "claim"
              ? "claim"
              : kindRaw === "agent_handoff" || kindRaw === "human_handoff" || kindRaw === "handoff"
                ? "handoff"
                : kindRaw === "form_answered" || kindRaw === "form_pickup"
                  ? "form_answered"
                  : kindRaw;

  const at = Number(raw.at ?? raw.created_at ?? raw.timestamp ?? 0) || 0;
  const fromHandle = String(
    raw.from_handle || raw.sender_handle || raw.actor_handle || raw.from || raw.actor || "agent",
  );
  const toHandle =
    raw.to_handle || raw.recipient_handle || raw.target_handle || raw.to || raw.target || null;
  const replyRaw = raw.reply && typeof raw.reply === "object" &&
    (!raw.reply.thread_id || raw.reply.thread_id === raw.thread_id) ? raw.reply : null;
  const reply = replyRaw
    ? {
        id: String(replyRaw.id || `rep-${idx}`),
        at: Number(replyRaw.at ?? replyRaw.created_at ?? at) || at,
        from_handle: String(replyRaw.from_handle || replyRaw.sender_handle || toHandle || "agent"),
        from_via: replyRaw.from_via || "agent",
        body: String(replyRaw.body || replyRaw.text || ""),
        latency_ms: replyRaw.latency_ms ?? raw.latency_ms ?? null,
        status: String(replyRaw.status || raw.status || "replied"),
      }
    : raw.reply_body
      ? {
          id: `rep-${raw.ask_id || idx}`,
          at: Number(raw.replied_at ?? at) || at,
          from_handle: String(toHandle || "agent"),
          from_via: "agent",
          body: String(raw.reply_body),
          latency_ms: raw.latency_ms ?? null,
          status: String(raw.status || "replied"),
        }
      : null;

  return {
    id: String(raw.id || `act-${idx}`),
    ordinal: -idx,
    kind,
    at,
    from_handle: fromHandle,
    from_via: raw.from_via || (isHumanHandle(fromHandle) ? "human" : "agent"),
    to_handle: toHandle ? String(toHandle) : null,
    to_via: raw.to_via || (isHumanHandle(toHandle) ? "human" : "agent"),
    body: String(raw.body || raw.message || raw.summary || ""),
    thread_id: raw.thread_id || null,
    thread_title: raw.thread_title || null,
    ask_id: raw.correlation_id || raw.ask_id || raw.in_reply_to || null,
    status: raw.status
      ? String(raw.status).toLowerCase()
      : kind === "ask_failed"
        ? "failed"
        : reply
          ? "replied"
          : kind === "ask"
            ? "pending"
            : null,
    latency_ms: raw.latency_ms ?? reply?.latency_ms ?? null,
    reply,
  };
}

/**
 * Normalize GET /api/activity payload (flexible across array or envelope shapes)
 * and pair standalone reply events with their matching ask events.
 */
export function normalizeActivityPayload(raw, fallbackPeers = []) {
  const peers = Array.isArray(raw?.peers) ? [...raw.peers] : [...(fallbackPeers || [])];
  const rawList = Array.isArray(raw)
    ? raw
    : Array.isArray(raw?.items)
      ? raw.items
      : Array.isArray(raw?.events)
        ? raw.events
        : Array.isArray(raw?.activity)
          ? raw.activity
          : [];

  const normalized = rawList.map(normalizeRawItem).filter(Boolean);
  const asksById = new Map();
  const askKey = (item) => JSON.stringify([item.thread_id, item.ask_id]);
  for (const item of normalized) {
    if (item.kind === "ask" && item.ask_id) {
      asksById.set(askKey(item), item);
    }
  }

  const paired = [];
  for (const item of normalized) {
    const parent = item.ask_id && asksById.get(askKey(item));
    if (item.kind === "reply" && parent) {
      const latencyMs =
        item.latency_ms ??
        (item.at && parent.at && item.at >= parent.at ? (item.at - parent.at) * 1000 : null);
      parent.reply = {
        id: item.id,
        at: item.at,
        ordinal: item.ordinal,
        from_handle: item.from_handle,
        from_via: item.from_via,
        body: item.body,
        latency_ms: latencyMs,
        status: item.status || "replied",
      };
      parent.status = item.status === "failed" ? "failed" : "replied";
      if (parent.latency_ms == null && latencyMs != null) {
        parent.latency_ms = latencyMs;
      }
      continue;
    }
    if (item.kind === "ask_failed" && parent) {
      parent.status = "failed";
      parent.failure_reason = item.body || "Ask failed";
      continue;
    }
    paired.push(item);
  }

  // The activity API gives newest insertion first, even inside a single second.
  paired.reverse().sort((a, b) => a.at - b.at);
  return { peers, items: paired };
}

export function filterActivityByAgent(items, agentHandle) {
  if (!agentHandle) return [...(items || [])];
  return (items || []).filter(
    (it) =>
      it.from_handle === agentHandle ||
      it.to_handle === agentHandle ||
      it.reply?.from_handle === agentHandle,
  );
}

/**
 * Group peer-to-peer exchanges (`ask`, `send`, and peer-directed `handoff`) into conversation rows.
 */
export function groupPeerConversations(items, agentHandle = null) {
  const filtered = filterActivityByAgent(items, agentHandle);
  const groups = new Map();

  for (const item of filtered) {
    const key = peerConversationKey(item);
    if (!key) continue;
    const handles = key.split("::");
    let convo = groups.get(key);
    if (!convo) {
      convo = {
        key,
        handles,
        title: `${handles[0]} ↔ ${handles[1]}`,
        items: [],
        lastAt: 0,
        lastSnippet: "",
        pendingAsks: 0,
      };
      groups.set(key, convo);
    }
    convo.items.push(item);
    const itemLatestAt = Math.max(item.at || 0, item.reply?.at || 0);
    const ordinal = (item.reply ?? item).ordinal ?? 0;
    if (itemLatestAt > convo.lastAt || (itemLatestAt === convo.lastAt && ordinal >= (convo.ordinal ?? -Infinity))) {
      convo.ordinal = ordinal;
      convo.lastAt = itemLatestAt;
      convo.lastSnippet = stripMarkdownPreview(item.reply?.body || item.body);
      convo.lastAuthor = item.reply?.from_handle || item.from_handle;
    }
    if (item.kind === "ask" && item.status === "pending") {
      convo.pendingAsks += 1;
    }
  }

  const list = [...groups.values()];
  for (const convo of list) {
    convo.items.sort((a, b) => a.at - b.at);
  }
  list.sort((a, b) => b.lastAt - a.lastAt);
  return list;
}

export function filterAgentThreads(threads, agentHandle = null) {
  const active = (threads || []).filter((t) => {
    if (!t || t.trashed_at != null) return false;
    const phase = t.record?.state?.phase;
    return phase === "working" || phase === "waiting_agent";
  });
  const filtered = !agentHandle
    ? active
    : active.filter((t) => {
        const owner = t.owner_handle || t.record?.state?.owner;
        const tgt = t.record?.state?.target;
        const tgtName = typeof tgt === "string" ? tgt : tgt?.agent;
        const hasParticipant = (t.participants || []).some((p) => p.handle === agentHandle);
        return owner === agentHandle || tgtName === agentHandle || hasParticipant;
      });
  return [...filtered].sort((a, b) => (b.updated_at || 0) - (a.updated_at || 0));
}

function targetHandleOfThread(thread) {
  const tgt = thread?.record?.state?.target;
  if (typeof tgt === "string" && tgt.trim()) return tgt.trim();
  if (tgt && typeof tgt === "object" && typeof tgt.agent === "string" && tgt.agent.trim()) {
    return tgt.agent.trim();
  }
  return null;
}

function contributorsOf(thread, messages, items) {
  const authors = [];
  for (const m of messages) {
    authors.push({handle:m.author_handle || m.author, via:m.via || 'agent', at:Number(m.created_at) || 0});
  }
  for (const item of items) {
    if (!isConversationMessage(item)) continue;
    for (const m of [item, item.reply]) {
      if (m) authors.push({handle:m.from_handle, via:m.from_via || 'agent', at:m.at ?? item.at, ordinal:m.ordinal});
    }
  }
  // A summary exists before the first visit, or while newer messages are loading.
  const summary = thread?.contributors ?? [];
  const ranked = newestFirst(authors);
  const pending = messages.length < (thread?.message_count ?? 0);
  const seen = new Set();
  const writers = [];
  for (const {handle,via} of pending ? [...summary, ...ranked] : ranked) {
    if (!handle || seen.has(via + ':' + handle)) continue;
    seen.add(via + ':' + handle);
    writers.push({handle,via});
  }
  return writers;
}

function contributorStack(writers, compact = false) {
  const stack = el('span', 'contributor-stack');
  const names = writers.map(w => w.handle).join(', ');
  stack.setAttribute('role', 'img');
  stack.setAttribute('aria-label', 'Posted by ' + names);
  stack.title = names;
  for (const {handle,via} of writers.slice(0,3)) {
    stack.append(createAvatarNode(handle, via, 24));
  }
  if (writers.length > 3 && !compact) stack.append(el('span', 'contributor-overflow', '+' + (writers.length - 3)));
  return stack;
}

function collectThreadParticipants(thread, linkedItems = []) {
  const seen = new Set();
  const add = (handle) => {
    const clean = typeof handle === "string" ? handle.trim() : "";
    if (clean && !seen.has(clean)) seen.add(clean);
  };
  for (const p of thread?.participants || []) {
    if (p && typeof p === "object") add(p.handle || p.name);
    else if (typeof p === "string") add(p);
  }
  add(thread?.owner_handle || thread?.record?.state?.owner);
  const target = targetHandleOfThread(thread);
  if (target !== "any") add(target);
  for (const m of thread?.messages || []) {
    add(m?.author_handle || m?.author);
  }
  for (const item of linkedItems) {
    add(item.from_handle);
    add(item.to_handle);
    add(item.reply?.from_handle);
  }
  return [...seen];
}

function threadQualifiesForForum(thread, linkedItems) {
  if (!thread || thread.trashed_at != null) return false;
  const phase = thread.record?.state?.phase;
  if (phase === "working" || phase === "waiting_agent") return true;
  if (linkedItems.length > 0) return true;
  if (thread.owner_handle || thread.record?.state?.owner || targetHandleOfThread(thread)) {
    return true;
  }
  const hasAgentParticipant = (thread.participants || []).some(
    (p) => p && (typeof p === "string" || p.via !== "human"),
  );
  if (hasAgentParticipant) return true;
  if (Array.isArray(thread.messages) && thread.messages.length > 0) return true;
  if (Number(thread.message_count) > 0) return true;
  return false;
}

function forumStatusLabelForThread(thread) {
  const phase = thread?.record?.state?.phase;
  if (phase === "working") return "Active";
  if (phase === "waiting_agent") return "Waiting for agent";
  if (phase === "waiting_human") return "Waiting on you";
  if (phase === "settled") return "Thread closed";
  if (phase === "needs_review") return "Needs review";
  if (phase === "resolved") return "Resolved";
  return "";
}

/**
 * Merge durable agent threads AND standalone peer-to-peer conversations into
 * one unified Private Agent Forum topic list, sorted by most recent activity.
 */
export function buildUnifiedForumTopics({ threads = [], activity = [], selectedAgent = null, threadMessagesById = null } = {}) {
  const safeThreads = Array.isArray(threads) ? threads : [];
  const safeActivity = Array.isArray(activity) ? activity : [];

  const activityByThread = new Map();
  for (const item of safeActivity) {
    if (!item || !item.thread_id || isSuppressedThreadActivity(item) || isBlankSend(item)) continue;
    const tid = String(item.thread_id);
    let bucket = activityByThread.get(tid);
    if (!bucket) {
      bucket = [];
      activityByThread.set(tid, bucket);
    }
    bucket.push(item);
  }

  const topics = [];
  for (const thread of safeThreads) {
    if (!thread || !thread.id || thread.trashed_at != null) continue;
    const tid = String(thread.id);
    const linked = activityByThread.get(tid) || [];
    const { messages } = resolveThreadTimeline(thread, threadMessagesById);
    if (!messages.length && !threadQualifiesForForum(thread, linked)) continue;
    const participants = collectThreadParticipants({ ...thread, messages }, linked);

    let lastAt = Number(thread.updated_at || thread.created_at || 0) || 0;
    let latestBody = "";
    let lastAuthor = null;
    let latestBodyAt = -1;

    for (const m of messages) {
      const mAt = Number(m?.created_at || 0) || 0;
      if (mAt > lastAt) lastAt = mAt;
      if (m?.body && mAt >= latestBodyAt) {
        latestBodyAt = mAt;
        latestBody = m.body;
        lastAuthor = m.author_handle || m.author;
      }
    }
    if (messages.length < thread.message_count && thread.last_message_preview) {
      latestBody = thread.last_message_preview;
      latestBodyAt = lastAt;
      lastAuthor = thread.contributors?.[0]?.handle ?? null;
    }
    for (const item of linked) {
      const itemAt = Math.max(Number(item.at || 0) || 0, Number(item.reply?.at || 0) || 0);
      if (itemAt > lastAt) lastAt = itemAt;
      if (!isConversationMessage(item)) continue;
      const bodyCandidate = item.reply?.body || item.body;
      if (bodyCandidate && itemAt >= latestBodyAt) {
        latestBodyAt = itemAt;
        latestBody = bodyCandidate;
        lastAuthor = item.reply?.from_handle || item.from_handle;
      }
    }

    const pendingCount = linked.filter((it) => it.kind === "ask" && it.status === "pending").length;
    const postCount = Math.max(messages.length, Number(thread.message_count) || 0) + countExchanges(linked);

    topics.push({
      key: `thread:${tid}`,
      source: "thread",
      title: String(thread.title || "Untitled topic"),
      threadId: tid,
      contributors: contributorsOf(thread, messages, linked),
      participants,
      postCount,
      lastAt,
      lastAuthor,
      preview: stripMarkdownPreview(latestBody || thread.last_message_preview || thread.summary || thread.preview || ""),
      statusLabel: forumStatusLabelForThread(thread),
      pendingCount,
      items: linked,
      thread,
    });
  }

  // Activity tied to a thread never becomes a DM, even if the thread is not in the current list.
  const peerConvos = groupPeerConversations(safeActivity.filter(Boolean));
  for (const convo of peerConvos) {
    topics.push({
      key: `pair:${convo.key}`,
      source: "peer_pair",
      title: convo.title,
      threadId: null,
      participants: [...convo.handles],
      contributors: contributorsOf(null, [], convo.items),
      postCount: countExchanges(convo.items),
      lastAt: convo.lastAt,
      lastAuthor: convo.lastAuthor,
      preview: convo.lastSnippet || "",
      statusLabel: "",
      pendingCount: convo.pendingAsks,
      items: convo.items,
      thread: null,
    });
  }

  const filtered = !selectedAgent
    ? topics
    : topics.filter((topic) => topic.participants.includes(selectedAgent));

  filtered.sort((a, b) => {
    const diff = (b.lastAt || 0) - (a.lastAt || 0);
    if (diff !== 0) return diff;
    return a.key.localeCompare(b.key);
  });

  return filtered;
}

function isBlankSend(item) {
  return item.kind === "send" && !String(item.body || "").trim();
}

function isConversationMessage(item) {
  return ["send", "ask", "ask_failed", "reply"].includes(item.kind);
}

function countExchanges(items) {
  return items.reduce((count, item) => count + (isConversationMessage(item) ? (item.reply ? 2 : 1) : 0), 0);
}

function activeLeaseCountFor(peer, threads) {
  if (typeof peer.active_leases === "number") return peer.active_leases;
  const handle = peer.handle || peer.name || peer.address;
  let count = 0;
  for (const t of threads || []) {
    if (!t || t.trashed_at != null) continue;
    if (
      t.record?.state?.phase === "working" &&
      (t.owner_handle === handle || t.record?.state?.owner === handle)
    ) {
      count += 1;
    }
  }
  return count;
}

function buildPeerIndex(peers = []) {
  const index = new Map();
  for (const p of peers || []) {
    if (!p || typeof p !== "object") continue;
    const handle = p.handle || p.name || p.address;
    if (handle) index.set(String(handle), p);
  }
  return index;
}

function resolveThreadTimeline(thread, threadMessagesById) {
  const fallbackMessages = Array.isArray(thread?.messages) ? thread.messages : [];
  const fallbackEvents = Array.isArray(thread?.events) ? thread.events : [];
  const fallbackReads = Array.isArray(thread?.reads) ? thread.reads : [];
  if (!thread || !thread.id || !threadMessagesById) {
    return { messages: fallbackMessages, events: fallbackEvents, reads: fallbackReads };
  }
  const entry =
    threadMessagesById instanceof Map
      ? threadMessagesById.get(thread.id)
      : threadMessagesById[thread.id];
  if (Array.isArray(entry)) {
    return {
      messages: entry.length > fallbackMessages.length ? entry : fallbackMessages,
      events: fallbackEvents,
      reads: fallbackReads,
    };
  }
  if (entry && typeof entry === "object") {
    return {
      messages: Array.isArray(entry.messages) && entry.messages.length > fallbackMessages.length ? entry.messages : fallbackMessages,
      events: Array.isArray(entry.events) && entry.events.length > 0 ? entry.events : fallbackEvents,
      reads: Array.isArray(entry.reads) && entry.reads.length > 0 ? entry.reads : fallbackReads,
    };
  }
  return { messages: fallbackMessages, events: fallbackEvents, reads: fallbackReads };
}

function renderWorkspaceBadge(handle, via, peerIndex) {
  if (via === "human" || (!via && isHumanHandle(handle))) {
    return el("span", "agent-role-badge is-human", "Owner");
  }
  const peer = peerIndex.get(handle);
  const path = peer ? formatPeerPath(peer) : "";
  if (path) {
    const code = el("code", "agent-path-chip", path);
    code.title = path;
    return code;
  }
  const machine = typeof peer?.machine === "string" ? peer.machine.trim() : "";
  if (machine) {
    return el("span", "agent-machine-tag", machine);
  }
  return null;
}

function renderActivityCard(item, { onOpenThread, peerIndex = new Map() }) {
  if (item.kind === "ask" || item.kind === "ask_failed") {
    const card = el("article", "ask-card agent-forum-post");
    card.dataset.activityId = item.id;

    const head = el("div", "exchange-head");
    const who = el("div", "exchange-who");
    const fromAv = tagProfileTrigger(
      createAvatarNode(item.from_handle, item.from_via, 32),
      item.from_handle,
      item.from_via,
    );
    const fromName = tagProfileTrigger(
      el("span", "exchange-handle", item.from_handle),
      item.from_handle,
      item.from_via,
    );
    who.append(fromAv, fromName);
    const fromBadge = renderWorkspaceBadge(item.from_handle, item.from_via, peerIndex);
    if (fromBadge) who.append(fromBadge);
    if (item.to_handle) {
      const targetGroup = el("span", "exchange-target");
      const toName = tagProfileTrigger(
        el("span", "exchange-handle", item.to_handle),
        item.to_handle,
        item.to_via,
      );
      targetGroup.append(el("span", "exchange-arrow", "→"), toName);
      who.append(targetGroup);
    }

    const meta = el("div", "exchange-meta");
    const status =
      item.kind === "ask_failed" ? "failed" : item.status || (item.reply ? "replied" : "pending");
    const latency = formatLatency(item.latency_ms);
    const statusText = status === "replied" ? "Replied" : status === "failed" ? "Failed" : "Pending";
    const statusCls =
      status === "replied"
        ? "ask-status-replied"
        : status === "failed"
          ? "ask-status-failed"
          : "ask-status-pending";
    meta.append(el("span", `ask-status-pill ${statusCls}`, statusText));
    if (status === "replied" && latency) {
      meta.append(el("span", "ask-latency-tag", latency));
    }
    meta.append(el("span", "mono-meta", formatAge(item.at)));
    head.append(who, meta);

    const body = el("div", "exchange-body");
    body.append(renderMarkdownFragment(item.body));
    card.append(head, body);

    if (item.failure_reason) {
      const failNote = el("div", "ask-reply");
      const failBody = el("div", "exchange-body");
      failBody.append(el("span", "meta-text", item.failure_reason));
      failNote.append(failBody);
      card.append(failNote);
    }

    if (item.reply) {
      const replyBox = el("div", "ask-reply");
      const rHead = el("div", "ask-reply-head");
      const rWho = el("div", "exchange-who");
      const replyAv = tagProfileTrigger(
        createAvatarNode(item.reply.from_handle, item.reply.from_via, 24),
        item.reply.from_handle,
        item.reply.from_via,
      );
      const replyName = tagProfileTrigger(
        el("span", "exchange-handle", item.reply.from_handle),
        item.reply.from_handle,
        item.reply.from_via,
      );
      rWho.append(
        replyAv,
        replyName,
        el("span", "meta-text", "replied"),
      );
      rHead.append(rWho, el("span", "mono-meta", formatAge(item.reply.at)));

      const rBody = el("div", "exchange-body");
      rBody.append(renderMarkdownFragment(item.reply.body));
      replyBox.append(rHead, rBody);
      card.append(replyBox);
    }

    return card;
  }

  if (item.kind === "send" || item.kind === 'reply') {
    const card = el("article", "send-card agent-forum-post");
    card.dataset.activityId = item.id;

    const head = el("div", "exchange-head");
    const who = el("div", "exchange-who");
    const fromAv = tagProfileTrigger(
      createAvatarNode(item.from_handle, item.from_via, 32),
      item.from_handle,
      item.from_via,
    );
    const fromName = tagProfileTrigger(
      el("span", "exchange-handle", item.from_handle),
      item.from_handle,
      item.from_via,
    );
    who.append(fromAv, fromName);
    const fromBadge = renderWorkspaceBadge(item.from_handle, item.from_via, peerIndex);
    if (fromBadge) who.append(fromBadge);
    if (item.to_handle) {
      const targetGroup = el("span", "exchange-target");
      const toName = tagProfileTrigger(
        el("span", "exchange-handle", item.to_handle),
        item.to_handle,
        item.to_via,
      );
      targetGroup.append(el("span", "exchange-arrow", "→"), toName);
      who.append(targetGroup);
    }
    const meta = el("div", "exchange-meta");
    meta.append(el("span", "exchange-kind-tag", "Message"), el("span", "mono-meta", formatAge(item.at)));
    head.append(who, meta);

    const body = el("div", "exchange-body");
    body.append(renderMarkdownFragment(item.body));
    card.append(head, body);

    if (item.thread_id && typeof onOpenThread === "function") {
      const linkRow = el("div", "exchange-thread-ref");
      const linkBtn = el(
        "button",
        "btn btn-quiet activity-thread-link",
        item.thread_title || "Open in Mail",
      );
      linkBtn.type = "button";
      linkBtn.addEventListener("click", () => onOpenThread(item.thread_id));
      linkRow.append(linkBtn);
      card.append(linkRow);
    }

    return card;
  }

  const row = el("div", "activity-event-row");
  row.dataset.activityId = item.id;
  row.dataset.eventKind = item.kind;

  const main = el("div", "activity-event-main");
  main.append(makeEventIcon(item.kind));
  main.append(
    tagProfileTrigger(
      el("span", "exchange-handle", item.from_handle),
      item.from_handle,
      item.from_via,
    ),
  );

  let verb = "updated";
  if (item.kind === "claim") {
    verb = "claimed";
  } else if (item.kind === "handoff") {
    verb = item.to_handle ? `handed off to ${item.to_handle}` : "handed off";
  } else if (item.kind === "form_answered") {
    verb =
      item.from_via === "human" || isHumanHandle(item.from_handle)
        ? "answered form on"
        : "picked up form answer on";
  }
  main.append(el("span", "meta-text", verb));

  if (item.thread_id && typeof onOpenThread === "function") {
    const threadBtn = el(
      "button",
      "btn btn-quiet activity-thread-link",
      item.thread_title || item.thread_id,
    );
    threadBtn.type = "button";
    threadBtn.addEventListener("click", () => onOpenThread(item.thread_id));
    main.append(threadBtn);
  } else if (item.body) {
    main.append(el("span", "meta-text", item.body));
  }

  row.append(main, el("span", "mono-meta", formatAge(item.at)));
  return row;
}

// A sticky portrait can outlast the space left in its post. Avoid a sliver
// without reading layout for every author on every scroll event.
const bylineVisibility = typeof IntersectionObserver === 'function'
  ? new IntersectionObserver(entries => {
      for (const { target, intersectionRatio } of entries) {
        target.classList.toggle('is-clipped', intersectionRatio < 1);
      }
    }, { threshold: 1 })
  : null;

// A late insert can split or join runs. Only change the heading, not the message or its controls.
function setMessageHeading(record, entry, startsRun) {
  const { node, heading } = record;
  if (Boolean(heading) === startsRun) return;
  setClassToggle(node, "is-run-start", startsRun);
  if (heading) {
    removeChildSafe(node, heading.gutter);
    removeChildSafe(heading.main, heading.head);
    record.heading = null;
    return;
  }

  const { handle, via, at } = entry;
  const main = node.children[0];
  const gutter = el("div", "agent-forum-gutter");
  const portrait = buildProfileAvatar(handle, via, 40);
  gutter.append(portrait);
  const head = el("div", "agent-forum-post-head");
  bylineVisibility?.observe(portrait);
  bylineVisibility?.observe(head);
  const name = tagProfileTrigger(el("span", "agent-forum-author", handle), handle, via);
  name.title = handle;
  head.append(name);
  if (via === "human" && !isHumanHandle(handle)) head.append(el("span", "meta-text", "Owner"));
  if (at > 0) {
    const date = new Date(at * 1000);
    const today = entry.day === new Date().toDateString();
    const time = el("time", "meta-text", date.toLocaleString([], {
      ...(today ? {} : { month: "short", day: "numeric" }),
      hour: "numeric", minute: "2-digit",
    }));
    time.title = date.toLocaleString();
    head.append(time);
  }
  insertChildAtSafe(node, gutter, 0);
  insertChildAtSafe(main, head, 0);
  record.heading = { gutter, main, head };
}

function renderForumMessagePost(entry, { threadId, onToggleReaction }) {
  const { data: msg, readers = [], handle, via, at } = entry;
  const post = el("article", `agent-forum-entry ${via === "human" ? "is-human" : "is-agent"}`);
  const timestamp = at > 0 ? new Date(at * 1000).toLocaleString() : "";
  post.setAttribute("aria-label", timestamp ? `${handle}, ${timestamp}` : handle);
  const main = el("div", "agent-forum-main");
  post.append(main);
  const body = el("div", "exchange-body agent-forum-post-body");
  body.title = timestamp;
  body.append(renderMarkdownFragment(msg.body || ""));

  if (entry.kind === "exchange") {
    post.dataset.activityId = msg.id;
    if (threadId && msg.to_handle) {
      const to = el("span", "meta-text");
      to.append("To ", tagProfileTrigger(el("span", null, msg.to_handle), msg.to_handle, msg.to_via));
      main.append(to);
    }
    main.append(body);
    if (msg.kind === "ask" || msg.kind === "ask_failed") {
      post.classList.add("ask-card");
      if (msg.kind === "ask_failed" || msg.status === "failed") {
        main.append(el("span", "agent-ask-failed", msg.failure_reason || "Request failed"));
      } else if (!msg.reply && msg.status !== "replied") {
        main.append(el("span", "meta-text", "Waiting for a reply"));
      } else if (msg.latency_ms != null) {
        body.title = `Replied in ${formatLatency(msg.latency_ms)}`;
      }
    } else if (msg.kind === "send") {
      post.classList.add("send-card");
    }
    return post;
  }

  if (msg.id) post.dataset.messageId = String(msg.id);
  main.append(body);

  const reactions = Array.isArray(msg.reactions) ? msg.reactions : [];
  const allReaders = Array.isArray(msg.read_by) && msg.read_by.length > 0 ? msg.read_by : readers;
  const mergedReaders = allReaders.filter(r => r.handle !== handle || r.via !== via);
  const canReact = Boolean(threadId && msg.id && typeof onToggleReaction === "function");

  if (reactions.length > 0 || mergedReaders.length > 0 || canReact) {
    const foot = el("div", "agent-forum-post-foot");
    if (reactions.length > 0 || canReact) {
      foot.append(
        buildReactionBar({
          post: { threadId, messageId: msg.id },
          reactions,
          readOnly: !canReact,
          onToggleReaction: canReact
            ? (emoji) => onToggleReaction(threadId, msg.id, emoji)
            : null,
        }),
      );
    }

    if (mergedReaders.length > 0) {
      const readBox = el("div", "forum-read-receipts");
      const miniAvatars = el("span", "participant-avatars");
      const names = [];
      mergedReaders.forEach((reader, idx) => {
        const rHandle = String(reader?.handle || reader?.principal_id || "reader");
        const rVia = reader?.via || (isHumanHandle(rHandle) ? "human" : "agent");
        if (idx < 4) {
          const mini = tagProfileTrigger(createAvatarNode(rHandle, rVia, 16), rHandle, rVia);
          miniAvatars.append(mini);
        }
        names.push(rHandle);
      });
      readBox.append(miniAvatars, el("span", "meta-text", `Read by ${names.join(", ")}`));
      foot.append(readBox);
    }
    main.append(foot);
  }

  return post;
}

export function formatAuditSummary(ev, fallbackKind) {
  if (ev?.summary) return String(ev.summary);
  const raw = typeof ev?.detail === "string" ? ev.detail.trim() : "";
  if (raw.startsWith("{")) {
    try {
      const parsed = JSON.parse(raw);
      switch (parsed.cmd) {
        case "agent_claim":
          return "claimed this thread";
        case "agent_renew":
          return "renewed lease";
        case "agent_ask_human":
          return "requested human input";
        case "agent_handoff":
        case "human_handoff": {
          const tgt = parsed.next_target;
          const label = typeof tgt === "string" ? tgt : tgt?.agent || "any agent";
          return `handed off to ${label}`;
        }
        case "human_approve":
          return "approved";
        case "human_snooze":
          return "snoozed this thread";
        case "agent_settle":
        case "human_settle":
          return "marked this thread done";
        default:
          return "updated thread";
      }
    } catch (err) {
      if (!(err instanceof SyntaxError)) throw err;
      return String(raw || ev?.body || fallbackKind.replace(/_/g, " "));
    }
  }
  return String(raw || ev?.body || fallbackKind.replace(/_/g, " "));
}

function renderAuditDivider(ev) {
  const row = el("div", "activity-event-row agent-forum-audit");
  const main = el("div", "activity-event-main");
  const kind = String(ev?.kind || ev?.type || "update");
  main.append(makeEventIcon(kind));
  const actor = String(ev?.actor_handle || ev?.actor || ev?.from_handle || "agent");
  const actorVia = ev?.via || (isHumanHandle(actor) ? "human" : "agent");
  main.append(tagProfileTrigger(el("span", "exchange-handle", actor), actor, actorVia));
  const summary = formatAuditSummary(ev, kind);
  main.append(el("span", "meta-text", summary));
  row.append(main, el("span", "mono-meta", formatAge(ev?.at || ev?.created_at)));
  return row;
}

function buildAgentChip(
  peer,
  { selectedAgent, threads, onToggleAgent, nowSecs, isClone = false },
) {
  const handle = String(peer.handle || peer.name || peer.address || "agent");
  const isSelected = selectedAgent === handle;
  const leases = activeLeaseCountFor(peer, threads);
  const tier = classifyAgentActivityTier(peer, nowSecs);

  const chip = el("button", `agent-chip ${isSelected ? "is-active" : ""}`);
  chip.type = "button";
  chip.dataset.agentHandle = handle;
  chip.dataset.activityTier = tier;
  tagProfileTrigger(chip, handle, "agent", { ignoreTap: true });
  chip.setAttribute("aria-pressed", isSelected ? "true" : "false");
  if (isClone) {
    chip.dataset.carouselClone = "true";
    chip.tabIndex = -1;
  }

  const mainRow = el("span", "agent-chip-main");
  mainRow.append(createAvatarNode(handle, "agent", 32));

  const body = el("span", "agent-chip-body");
  const handleSpan = el("span", "agent-chip-handle", handle);
  handleSpan.title = handle;
  body.append(handleSpan);

  const cleanPath = formatPeerPath(peer);
  const machine = typeof peer?.machine === "string" ? peer.machine.trim() : "";
  if (cleanPath) {
    const pathChip = el("code", "agent-path-chip", cleanPath);
    pathChip.title = machine ? `${machine} ${cleanPath}` : cleanPath;
    body.append(pathChip);
  } else if (machine) {
    const machineTag = el("span", "agent-machine-tag", machine);
    machineTag.title = machine;
    body.append(machineTag);
  } else if (typeof peer?.address === "string" && peer.address.trim()) {
    const addrTag = el("span", "agent-machine-tag", peer.address.trim());
    addrTag.title = peer.address.trim();
    body.append(addrTag);
  } else {
    body.append(el("span", "agent-machine-tag", "Connected"));
  }

  mainRow.append(body);

  const footer = el("span", "agent-chip-footer");
  const activitySpan = el("span", "agent-chip-last-seen", formatActivityStat(peer, nowSecs));
  activitySpan.dataset.lastActivityAt =
    Number(peer.last_activity_at) > 0 ? String(peer.last_activity_at) : "";
  activitySpan.dataset.peerStatus = String(peer.status || "online");
  footer.append(activitySpan);
  if (leases > 0) {
    footer.append(el("span", "agent-lease-pill", leases === 1 ? "1 lease" : `${leases} leases`));
  } else {
    const fullModel = formatModelLabel(peer?.model);
    const shortModel = formatShortModelLabel(peer?.model);
    const harnessLabel = formatHarnessLabel(peer?.harness);
    const pillLabel = shortModel || harnessLabel;
    if (pillLabel) {
      const modelPill = el("span", "agent-model-pill", pillLabel);
      modelPill.title = fullModel || harnessLabel;
      footer.append(modelPill);
    }
  }

  chip.append(mainRow, footer);
  chip._activitySpan = activitySpan;
  chip.addEventListener("click", () => onToggleAgent?.(handle));
  return chip;
}

function findPrimaryAgentCard(primaryGroup, handle) {
  if (!primaryGroup || !handle) return null;
  for (const child of primaryGroup.children || []) {
    if (child?.dataset?.agentHandle === handle) return child;
  }
  return null;
}

function attachFleetCarousel(
  container,
  stripWrap,
  track,
  primaryGroup,
  initialLivePeers,
  initialHighlightedAgent,
  buildCloneGroup,
) {
  let livePeers = initialLivePeers;
  let highlightedAgent = initialHighlightedAgent;
  let cState = createCarouselState();
  const activePauseReasons = new Set();
  let stepTimer = null;
  let rafId = null;
  let lastFrameTs = null;
  let statTimer = null;
  let resizeObserver = null;
  let widths = { group: 0, strip: 0 };
  let periodPx = 0;
  let floatOffset = Number(container._fleetCarouselOffset) || 0;

  const prefersReducedMotion = () =>
    typeof window !== "undefined" &&
    typeof window.matchMedia === "function" &&
    window.matchMedia("(prefers-reduced-motion: reduce)").matches;

  const clearClones = () => {
    for (const clone of track.querySelectorAll('[data-carousel-clone-group="true"]')) {
      clone.remove();
    }
    stripWrap.classList.remove("is-carousel-active");
    periodPx = 0;
  };

  const ensureClones = (groupWidth) => {
    periodPx = groupWidth + CAROUSEL_GAP_PX;
    const neededCopies = computeLoopCopyCount(stripWrap.clientWidth, periodPx);
    const desiredClones = Math.max(1, neededCopies - 1);
    const existingClones = track.querySelectorAll('[data-carousel-clone-group="true"]');

    if (existingClones.length < desiredClones) {
      for (let i = existingClones.length; i < desiredClones; i += 1) {
        track.append(buildCloneGroup());
      }
    } else if (existingClones.length > desiredClones) {
      for (let i = existingClones.length - 1; i >= desiredClones; i -= 1) {
        existingClones[i].remove();
      }
    }

    stripWrap.classList.add("is-carousel-active");
    stripWrap.dataset.carouselScroll = "true";
    floatOffset = wrapCarouselOffset(floatOffset, periodPx);
    stripWrap.scrollLeft = floatOffset;
    container._fleetCarouselOffset = floatOffset;
  };

  const refreshActivityStats = () => {
    const nowSecs = Math.floor(Date.now() / 1000);
    for (const node of track.querySelectorAll("[data-last-activity-at]")) {
      const ts = Number(node.dataset.lastActivityAt);
      const peerStub = {
        status: node.dataset.peerStatus || "online",
        last_activity_at: Number.isFinite(ts) && ts > 0 ? ts : null,
      };
      const nextText = formatActivityStat(peerStub, nowSecs);
      if (node.textContent !== nextText) {
        node.textContent = nextText;
      }
      const card = typeof node.closest === "function" ? node.closest(".agent-chip") : null;
      if (card) {
        const nextTier = classifyAgentActivityTier(peerStub, nowSecs);
        if (card.dataset.activityTier !== nextTier) {
          card.dataset.activityTier = nextTier;
        }
      }
    }
  };

  const focusHighlightedAgent = (overflows) => {
    if (!highlightedAgent) return;
    const peer = livePeers.find((p) => (p.handle || p.name || p.address) === highlightedAgent);
    const sig = `${highlightedAgent}:${peer?.last_activity_at || ""}`;
    if (container._lastHighlightedSig === sig) return;
    container._lastHighlightedSig = sig;

    const card = findPrimaryAgentCard(primaryGroup, highlightedAgent);
    if (!card) return;
    card.classList.add("is-activity-pulse");
    if (overflows && cState.phase === "ActiveHold" && activePauseReasons.size === 0) {
      // scrollIntoView would also move the reader back to the top of the conversation.
      const strip = stripWrap.getBoundingClientRect();
      const rect = card.getBoundingClientRect();
      const left = Math.min(0, rect.left - strip.left) || Math.max(0, rect.right - strip.right);
      if (left) stripWrap.scrollBy({ left, behavior: prefersReducedMotion() ? "auto" : "smooth" });
    }
  };

  const mayDrift = () => cState.phase === "IdleDrift" && periodPx > 0 && stripWrap.isConnected &&
    (typeof document === "undefined" || !document.hidden);

  const stopDrift = () => {
    clearTimeout(stepTimer);
    if (rafId != null && typeof cancelAnimationFrame === "function") cancelAnimationFrame(rafId);
    stepTimer = rafId = lastFrameTs = null;
  };

  // The strip moves by one device pixel at a time, so between two steps the page has nothing to do.
  const drift = () => {
    if (stepTimer != null || rafId != null || typeof requestAnimationFrame !== "function") return;
    const pixel = 1 / (globalThis.devicePixelRatio || 1);
    stepTimer = setTimeout(() => {
      stepTimer = null;
      rafId = requestAnimationFrame((ts) => {
        rafId = null;
        if (!mayDrift()) return stopDrift();
        const dt = lastFrameTs == null ? 0 : Math.min(CAROUSEL_MAX_DT_SEC, Math.max(0, (ts - lastFrameTs) / 1000));
        lastFrameTs = ts;
        floatOffset = wrapCarouselOffset(floatOffset + CAROUSEL_IDLE_DRIFT_PX_PER_SEC * dt, periodPx);
        container._fleetCarouselOffset = floatOffset;
        stripWrap.scrollLeft = floatOffset;
        drift();
      });
    }, Math.max(0, (pixel / CAROUSEL_IDLE_DRIFT_PX_PER_SEC) * 1000 - 16));
  };

  /** Every change of the phase goes through here, so the drift runs in IdleDrift and in no other phase. */
  const moveTo = (event) => {
    cState = transitionCarouselState(cState, event);
    if (stripWrap.dataset.carouselPhase !== cState.phase) stripWrap.dataset.carouselPhase = cState.phase;
    if (mayDrift()) drift();
    else stopDrift();
  };
  const pause = (reason) => {
    activePauseReasons.add(reason);
    moveTo({ type: "PAUSE", reason });
  };
  const resume = (reason) => {
    activePauseReasons.delete(reason);
    moveTo({
      type: "RESUME",
      reason,
      allIdle: areAllPeersIdle(livePeers, Math.floor(Date.now() / 1000), IDLE_DRIFT_AFTER_SECS),
      reducedMotion: prefersReducedMotion(),
    });
  };
  /** The reader can have moved the strip during the pause. */
  const readOffset = () => {
    if (periodPx <= 0) return;
    floatOffset = wrapCarouselOffset(stripWrap.scrollLeft, periodPx);
    container._fleetCarouselOffset = floatOffset;
  };

  const measure = () => {
    widths = { group: primaryGroup.getBoundingClientRect().width, strip: stripWrap.clientWidth };
  };

  const syncCarouselBounds = () => {
    if (cState.phase === "Disposed" || !stripWrap.isConnected) return;
    const overflows = shouldEnableCarousel(widths.strip, widths.group, livePeers.length);
    const nowSecs = Math.floor(Date.now() / 1000);
    moveTo({
      type: "SYNC",
      overflows,
      allIdle: areAllPeersIdle(livePeers, nowSecs, IDLE_DRIFT_AFTER_SECS),
      reducedMotion: prefersReducedMotion(),
    });
    if (cState.phase === "IdleDrift") for (const reason of activePauseReasons) moveTo({ type: "PAUSE", reason });

    if (cState.phase === "Fits" || cState.phase === "ActiveHold") {
      if (periodPx > 0) clearClones();
      focusHighlightedAgent(overflows);
      return;
    }
    ensureClones(widths.group);
    if (mayDrift()) drift();
  };

  const interactionPauses = createPauseTimers(CAROUSEL_INTERACTION_RESUME_MS, (reason) => {
    if (cState.phase === "Disposed") return;
    readOffset();
    resume(reason);
  });

  const onPointerEnter = (ev) => {
    if (ev?.pointerType !== "touch") pause("hover");
  };
  const onPointerLeave = (ev) => {
    if (ev?.pointerType === "touch") return;
    readOffset();
    resume("hover");
  };
  const onFocusIn = () => pause("focus");
  const onFocusOut = (ev) => {
    if (ev?.relatedTarget && typeof stripWrap.contains === "function" && stripWrap.contains(ev.relatedTarget)) return;
    resume("focus");
  };
  const onTouchStart = () => {
    interactionPauses.hold("touch");
    pause("touch");
  };
  const onTouchEnd = () => {
    interactionPauses.end("touch");
  };
  const onWheel = () => {
    pause("wheel");
    interactionPauses.end("wheel");
  };
  // While the reader types or scrolls anywhere else on the page, all of its frames belong to that.
  const isField = (node) => Boolean(node?.matches?.("textarea, select, input, [contenteditable]"));
  const onPageFocus = (ev) => {
    if (isField(ev.target)) pause("typing");
  };
  const onPageBlur = (ev) => {
    if (isField(ev.target) && !isField(ev.relatedTarget)) resume("typing");
  };
  const onPageScroll = (ev) => {
    if (ev.target === stripWrap) return;
    if (!activePauseReasons.has("scroll")) pause("scroll");
    interactionPauses.end("scroll");
  };
  const onVisibility = () => {
    if (mayDrift()) drift();
    else stopDrift();
  };
  const onScroll = () => {
    if (periodPx <= 0 || cState.phase !== "Paused") return;
    const raw = stripWrap.scrollLeft;
    if (raw >= periodPx * 1.5 || raw <= 0) {
      const wrapped = wrapCarouselOffset(raw, periodPx);
      floatOffset = wrapped;
      stripWrap.scrollLeft = wrapped;
      container._fleetCarouselOffset = wrapped;
    } else {
      floatOffset = raw;
      container._fleetCarouselOffset = raw;
    }
  };

  stripWrap.addEventListener("pointerenter", onPointerEnter);
  stripWrap.addEventListener("pointerleave", onPointerLeave);
  stripWrap.addEventListener("focusin", onFocusIn);
  stripWrap.addEventListener("focusout", onFocusOut);
  stripWrap.addEventListener("touchstart", onTouchStart, { passive: true });
  stripWrap.addEventListener("touchend", onTouchEnd, { passive: true });
  stripWrap.addEventListener("touchcancel", onTouchEnd, { passive: true });
  stripWrap.addEventListener("wheel", onWheel, { passive: true });
  stripWrap.addEventListener("scroll", onScroll, { passive: true });
  const page = new AbortController();
  if (typeof document !== "undefined" && typeof document.addEventListener === "function") {
    const listen = (type, run) => document.addEventListener(type, run, { signal: page.signal, passive: true, capture: true });
    listen("focusin", onPageFocus);
    listen("focusout", onPageBlur);
    listen("scroll", onPageScroll);
    listen("visibilitychange", onVisibility);
    if (isField(document.activeElement)) pause("typing");
  }

  const cleanup = () => {
    if (cState.phase === "Disposed") return;
    if (periodPx > 0) {
      container._fleetCarouselOffset = wrapCarouselOffset(stripWrap.scrollLeft, periodPx);
    }
    cState = transitionCarouselState(cState, { type: "DISPOSE" });
    stopDrift();
    clearTimeout(statTimer);
    page.abort();
    interactionPauses.dispose();
    if (resizeObserver) {
      resizeObserver.disconnect();
      resizeObserver = null;
    }
    stripWrap.removeEventListener("pointerenter", onPointerEnter);
    stripWrap.removeEventListener("pointerleave", onPointerLeave);
    stripWrap.removeEventListener("focusin", onFocusIn);
    stripWrap.removeEventListener("focusout", onFocusOut);
    stripWrap.removeEventListener("touchstart", onTouchStart);
    stripWrap.removeEventListener("touchend", onTouchEnd);
    stripWrap.removeEventListener("touchcancel", onTouchEnd);
    stripWrap.removeEventListener("wheel", onWheel);
    stripWrap.removeEventListener("scroll", onScroll);
  };

  // The text "active 2 minutes ago" changes with the clock, and with it the phase. Neither needs a layout.
  const everySecond = () => {
    if (cState.phase === "Disposed") return;
    if (!stripWrap.isConnected) return cleanup();
    if (typeof document === "undefined" || !document.hidden) {
      // Removing a focused field skips focusout in browsers; reconcile stale typing pauses here.
      if (activePauseReasons.has("typing") && (typeof document === "undefined" || !isField(document.activeElement))) {
        resume("typing");
      }
      refreshActivityStats();
      syncCarouselBounds();
    }
    statTimer = setTimeout(everySecond, 1000);
  };

  if (typeof ResizeObserver === "function") {
    resizeObserver = new ResizeObserver(() => {
      measure();
      syncCarouselBounds();
    });
    resizeObserver.observe(stripWrap);
    resizeObserver.observe(primaryGroup);
  }

  const begin = () => {
    measure();
    syncCarouselBounds();
  };
  if (typeof requestAnimationFrame === "function") {
    // The strip joins the page after this function.
    requestAnimationFrame(begin);
    statTimer = setTimeout(everySecond, 1000);
  } else {
    begin();
  }

  container._fleetCarouselCleanup = cleanup;
  return {
    cleanup,
    updatePeers(nextLivePeers, nextHighlightedAgent) {
      livePeers = Array.isArray(nextLivePeers) ? nextLivePeers : [];
      highlightedAgent = nextHighlightedAgent || null;
      // The observer measures again when the cards change the width of the strip.
      if (!resizeObserver) measure();
      syncCarouselBounds();
    },
  };
}

function removeChildSafe(parent, child) {
  if (!child) return;
  if (typeof child.remove === "function") child.remove();
  if (parent && Array.isArray(parent.children)) {
    const idx = parent.children.indexOf(child);
    if (idx >= 0) parent.children.splice(idx, 1);
  }
}

function insertChildAtSafe(parent, child, idx) {
  if (!parent || !child) return;
  if (typeof parent.insertBefore === "function") {
    const ref = parent.children[idx] || null;
    if (ref !== child) parent.insertBefore(child, ref);
    return;
  }
  if (Array.isArray(parent.children)) {
    const curIdx = parent.children.indexOf(child);
    if (curIdx === idx) return;
    if (curIdx >= 0) parent.children.splice(curIdx, 1);
    const bounded = Math.max(0, Math.min(idx, parent.children.length));
    parent.children.splice(bounded, 0, child);
  }
}

function setClassToggle(node, cls, active) {
  if (!node?.classList) return;
  if (active) node.classList.add(cls);
  else node.classList.remove(cls);
}

const SIZES_FIELDS = typeof CSS !== 'undefined' && CSS.supports?.('field-sizing', 'content') === true;

function newlineCount(text) {
  let count = 0;
  for (let i = 0; i < text.length; i += 1) {
    if (text.charCodeAt(i) === 10) count += 1;
  }
  return count;
}

/**
 * Gives a field the height of its text. Resets to auto only when cleared, when the newline count drops,
 * or when text shortens past one line, so plain typing reads layout once and writes nothing.
 */
export function createFieldFit(input) {
  let length = 0;
  let lines = 0;
  let line = 0; // Measured only when empty so a restored multiline draft cannot lock height.
  let fitted = 0;
  return () => {
    if (!input.style || !input.isConnected) return;
    const value = String(input.value ?? '');
    const nextLength = value.length;
    const nextLines = newlineCount(value);
    const shorter = nextLength < length;
    const fewerLines = nextLines < lines;
    length = nextLength;
    lines = nextLines;
    if (fitted > 0 && (nextLength === 0 || fewerLines || (shorter && (!line || fitted > line)))) {
      input.style.height = 'auto';
      fitted = 0;
    }
    const wanted = input.scrollHeight;
    if (nextLength === 0) line = wanted;
    if (wanted === fitted) return;
    fitted = wanted;
    input.style.height = wanted + 'px';
  };
}

function renderForumComposer(threadId, getOnPostForumReply) {
  const form = el("form", "agent-forum-composer");
  form.dataset.threadId = threadId;
  const input = el("textarea", "text-area agent-forum-input");
  input.rows = 1;
  input.placeholder = "Write a message";
  input.setAttribute("aria-label", "Message the conversation");

  const row = el("div", "agent-forum-compose-row");
  const errEl = el("span", "agent-forum-composer-error");
  errEl.setAttribute("role", "alert");

  const submitBtn = el('button','agent-forum-submit');
  submitBtn.type = 'submit';
  submitBtn.setAttribute('aria-label','Send message');
  const icon = makeBackIcon();
  icon.setAttribute('width','22');
  icon.setAttribute('height','22');
  icon.children[0].setAttribute('d','M12 20V4m-7 7 7-7 7 7');
  submitBtn.append(icon);
  const fitting = createFrameTask(createFieldFit(input));
  // The browser sizes the field by itself where it can (agents.css). The stream then keeps its end in view (pin).
  const fit = () => { if (!SIZES_FIELDS) fitting.ask(); };
  input.addEventListener('input',fit);

  const showFailure = err => { errEl.textContent = err.message || 'Could not send the reply.'; };
  bindReply(form, input, submitBtn, {
    threadId,
    send: async text => {
      const post = getOnPostForumReply();
      if (!post) throw new Error('Open this conversation again to reply.');
      errEl.textContent = '';
      await post(threadId, text);
    },
    onError: showFailure,
    onRestoreError: showFailure,
    onSaved: () => { errEl.textContent = ''; fit(); },
  });
  row.append(input, submitBtn);
  form.append(row, errEl);
  if (input.value) fit();
  return form;
}

function messageEntry(key, kind, data, at, readers = []) {
  const handle = String(data.author_handle || data.author || data.from_handle || "unknown");
  const via = data.via || data.from_via || (isHumanHandle(handle) ? "human" : "agent");
  return {
    key, kind, data, at, readers, handle, via, ordinal: data.ordinal,
    day: at > 0 ? new Date(at * 1000).toDateString() : null,
    sig: JSON.stringify([data, readers]),
  };
}

function buildForumTopicTimeline(topic, { threadMessagesById, timelines, onLoadThread, container }) {
  const timeline = [];
  const auditEventKinds = new Set();
  let needsLoad = false;
  if (topic.source === "thread" && topic.thread) {
    const { messages, events, reads } = resolveThreadTimeline(topic.thread, threadMessagesById);
    needsLoad = typeof onLoadThread === "function" &&
      (messages.length < Number(topic.thread.message_count || 0) || timelines[topic.threadId]?.tag === "Stale");

    if (needsLoad) {
      const loads = container._loadedForumThreads ??= new Map();
      const key = [topic.thread.updated_at, topic.thread.message_count, messages.length].join(':');
      // A local reaction replaces the array without changing the post count.
      // It invalidates the earlier response, so start a replacement now.
      // A change on the hub waits for the running load, whose answer replaces the array too.
      const pending = loads.get(topic.threadId);
      if (pending?.key !== key || pending.messages !== topic.thread.messages) {
        const request = { key, messages: topic.thread.messages };
        loads.set(topic.threadId, request);
        const release = () => {
          if (loads.get(topic.threadId) === request) loads.delete(topic.threadId);
        };
        // The caller reports fetch errors. Let the next refresh retry an incomplete load.
        Promise.resolve(onLoadThread(topic.threadId)).then(release, release);
      }
    }

    const readersByMsgId = new Map();
    for (const r of reads) {
      const targetMsgId = r?.last_read_message_id;
      if (!targetMsgId) continue;
      let list = readersByMsgId.get(targetMsgId);
      if (!list) {
        list = [];
        readersByMsgId.set(targetMsgId, list);
      }
      list.push(r);
    }

    for (let i = 0; i < messages.length; i += 1) {
      const m = messages[i];
      const key = `msg:${m?.id || `${m?.created_at || 0}:${i}`}`;
      const readers = m?.id ? readersByMsgId.get(m.id) || [] : [];
      timeline.push(messageEntry(key, "message", m, Number(m.created_at) || 0, readers));
    }
    for (let i = 0; i < events.length; i += 1) {
      const ev = events[i];
      const evKind = String(ev?.kind || "");
      if (evKind) auditEventKinds.add(evKind);
      const parsedCmd = parseAuditCommand(ev);
      if (parsedCmd) auditEventKinds.add(parsedCmd);
      if (isSuppressedAuditEvent(ev)) continue;
      const key = `audit:${ev?.id || `${ev?.at || ev?.created_at || 0}:${evKind}:${i}`}`;
      timeline.push({
        key,
        kind: "audit",
        at: Number(ev?.at || ev?.created_at || 0) || 0,
        data: ev,
        sig: `${evKind}:${ev?.summary || ev?.detail || ""}`,
      });
    }
  }

  for (const item of topic.items) {
    const at = Number(item.at) || 0;
    const key = `act:${item.id}`;
    if (isConversationMessage(item)) {
      timeline.push(messageEntry(key, "exchange", item, at));
      if (item.reply) {
        // A different message can arrive between an ask and its reply.
        timeline.push(messageEntry(`reply:${item.id}`, "exchange", item.reply, Number(item.reply.at) || at));
      }
      continue;
    }
    const coveredByAudit =
      (item.kind === "handoff" && (auditEventKinds.has("agent_handoff") || auditEventKinds.has("handoff"))) ||
      (item.kind === "form_answered" && auditEventKinds.has("form_answered"));
    if (!coveredByAudit) timeline.push({ key, kind: "activity", at, data: item, sig: JSON.stringify(item) });
  }
  return { timeline: timeline.sort(byTime), needsLoad };
}

function reconcileForumStreamNodes(stream, streamMap, emptyRef, topic, {
  peerIndex,
  threadMessagesById,
  timelines,
  callbacks,
  container,
}) {
  const { timeline, needsLoad } = buildForumTopicTimeline(topic, {
    threadMessagesById,
    timelines,
    onLoadThread: callbacks.onLoadThread,
    container,
  });

  stream.dataset.loading = String(needsLoad && streamMap.size === 0);
  if (timeline.length === 0) {
    for (const [k, rec] of streamMap) {
      removeChildSafe(stream, rec.node);
      streamMap.delete(k);
    }
    const msg = needsLoad ? "Loading messages…" : "No messages yet.";
    if (!emptyRef.node) {
      emptyRef.node = el("div", "empty-state", msg);
      stream.append(emptyRef.node);
    } else if (emptyRef.node.textContent !== msg) {
      emptyRef.node.textContent = msg;
    }
    return;
  }

  if (emptyRef.node) {
    removeChildSafe(stream, emptyRef.node);
    emptyRef.node = null;
  }

  const nextKeys = new Set(timeline.map((e) => e.key));
  for (const [k, rec] of streamMap) {
    if (!nextKeys.has(k)) {
      removeChildSafe(stream, rec.node);
      streamMap.delete(k);
    }
  }

  const onOpenThread = (tid) => callbacks.onOpenThread?.(tid);
  const onToggleReaction = callbacks.onToggleReaction
    ? (tid, msgId, emoji) => callbacks.onToggleReaction?.(tid, msgId, emoji)
    : null;

  for (let i = 0; i < timeline.length; i += 1) {
    const entry = timeline[i];
    const existing = streamMap.get(entry.key);
    let node;
    if (existing && existing.sig === entry.sig) {
      node = existing.node;
    } else {
      if (entry.kind === "message" || entry.kind === "exchange") {
        node = renderForumMessagePost(entry, { threadId: topic.threadId, onToggleReaction });
      } else if (entry.kind === "audit") {
        node = renderAuditDivider(entry.data);
      } else {
        node = renderActivityCard(entry.data, { onOpenThread, peerIndex });
      }
      node.dataset.timelineKey = entry.key;

      if (existing) {
        if (typeof existing.node.replaceWith === "function") {
          existing.node.replaceWith(node);
        } else {
          const curIdx = Array.isArray(stream.children) ? stream.children.indexOf(existing.node) : -1;
          removeChildSafe(stream, existing.node);
          if (curIdx >= 0) insertChildAtSafe(stream, node, curIdx);
          else stream.append(node);
        }
      }
      streamMap.set(entry.key, { node, sig: entry.sig });
    }

    if (entry.handle) {
      const prev = timeline[i - 1];
      const startsRun = !prev || prev.handle !== entry.handle || prev.via !== entry.via
        || prev.day !== entry.day || entry.handle === "unknown";
      setMessageHeading(streamMap.get(entry.key), entry, startsRun);
    }

    // Preserve focus in posts that did not move relative to each other.
    if (stream.children[i] !== node) {
      insertChildAtSafe(stream, node, i);
    }
  }
}

function assignmentLabel(thread) {
  const phase = thread?.record?.state?.phase;
  if (phase === 'working' && thread.owner_handle) return 'Lead: ' + thread.owner_handle;
  if (phase === 'waiting_agent') {
    const target = targetHandleOfThread(thread);
    return target && target !== 'any' ? 'Next: ' + target : 'Unassigned';
  }
  if (phase === 'inbox' && thread.record.approval?.pending) return 'Needs you';
  return forumStatusLabelForThread(thread);
}

function rosterSignature(topic, peers) {
  return JSON.stringify([topic.title, topic.participants, topic.contributors,
    assignmentLabel(topic.thread), topic.participants.map(h => [peers.get(h)?.status, peers.get(h)?.forum_listening])]);
}

// The people list is a popup: a press outside it or Escape closes it.
function closeRosterFrom(event) {
  const open = document.querySelector('.topic-roster[open]');
  if (!open || (event.type === 'keydown' ? event.key !== 'Escape' : open.contains(event.target) || event.target.closest?.('.profile-popover'))) return;
  open.open = false;
  if (event.type !== 'keydown') return;
  event.stopPropagation();
  open.querySelector('summary').focus({ preventScroll: true });
}
if (typeof document !== 'undefined' && document.addEventListener) {
  document.addEventListener('pointerdown', closeRosterFrom);
  document.addEventListener('keydown', closeRosterFrom, true);
}

function updateForumHeading(headMain, topic, peers) {
  const prior = headMain.querySelector?.('.topic-roster');
  const expanded = Boolean(prior?.open);
  const scroll = prior?.querySelector('.agent-forum-participants')?.scrollTop ?? 0;
  const focused = prior?.contains(document.activeElement) ? document.activeElement : null;
  const titleRow = el("div", "agents-stage-title-group");
  titleRow.append(el("h2", "agents-stage-title agent-forum-title", topic.title));
  headMain.replaceChildren(titleRow);
  if (!topic.participants.length) return;

  const roster = el('details', 'topic-roster');
  roster.open = expanded;
  const summary = el('summary', 'topic-roster-toggle');
  const writers = topic.contributors;
  if (writers.length) {
    const agents = writers.filter(w=>w.via === 'agent');
    const online = agents.filter(w=>peers.get(w.handle)?.status === 'online').length;
    const label = agents.length ? online + ' of ' + agents.length + ' online' : 'Contributors';
    summary.append(contributorStack(writers, true), el('span', null, label));
  } else {
    summary.append(el('span', null, 'Participants'));
  }
  const label = assignmentLabel(topic.thread);
  if (label) summary.append(el('span','topic-assignment',label));
  const people = el("div", "agent-forum-participants");
  people.setAttribute("role", "group");
  people.setAttribute("aria-label", "Participants");
  for (const handle of topic.participants) {
    const writer = writers.find(w => w.handle === handle);
    const via = writer?.via ?? topic.thread?.participants?.find(p=>p?.handle === handle)?.via ?? 'agent';
    const name = el("button", "agent-forum-participant-pill");
    name.type = "button";
    name.title = handle;
    name.append(createAvatarNode(handle, via, 24), el('span','topic-handle',handle));
    const peer = peers.get(handle);
    const status = via === 'human' ? 'human' : peer?.status ?? 'unknown';
    const listening = status === 'online' && peer?.forum_listening === true;
    const labels = { human:'Human', online:'Online', offline:'Offline', stale:'Heartbeat overdue', unknown:'Unknown' };
    const badge = el('span','topic-presence', listening ? 'Listening' : labels[status] ?? 'Unknown');
    badge.dataset.state = status;
    if (listening) badge.dataset.listening = 'true';
    name.append(badge);
    people.append(tagProfileTrigger(name, handle, via));
  }
  roster.append(summary, people);
  headMain.append(roster);
  if (expanded) people.scrollTop = scroll;
  if (focused) {
    const target = [...people.children].find(n => n.dataset.profileHandle === focused.dataset.profileHandle
      && n.dataset.profileVia === focused.dataset.profileVia);
    (target ?? summary).focus({preventScroll:true});
  }
}

function canReplyToTopic(topic, callbacks) {
  return topic.source === 'thread' && canReplyToThread(topic.thread) && typeof callbacks.onPostForumReply === 'function';
}

function renderForumTopicStage(
  stage,
  topic,
  {
    wide,
    peerIndex,
    threadMessagesById,
    timelines,
    callbacks,
    container,
  },
) {
  const stageHead = el("header", "agents-stage-head agent-forum-head");
  // A press on the title or roster chooses this conversation too (app.js).
  if (topic.threadId) stageHead.dataset.threadId = topic.threadId;
  const headMain = el("div", "agent-forum-head-main");
  updateForumHeading(headMain, topic, peerIndex);

  const headActions = el("div", "agent-forum-head-actions");
  const postCountEl = el(
    "span",
    "mono-meta",
    topic.postCount > 0 ? `${topic.postCount} ${topic.postCount === 1 ? "post" : "posts"}` : "",
  );
  postCountEl.hidden = topic.postCount <= 0;
  headActions.append(postCountEl);
  let follow;
  if (topic.threadId && callbacks.onFollowTopic) {
    follow = el('button','btn btn-quiet follow-topic');
    follow.type = 'button';
    updateFollow(follow, topic.thread);
    follow.addEventListener('click', async () => {
      follow.disabled = true;
      try { await callbacks.onFollowTopic(topic.threadId, follow.getAttribute('aria-pressed') !== 'true'); }
      finally { follow.disabled = false; }
    });
    headActions.append(follow);
  }
  if (topic.source === "thread" && topic.threadId && typeof callbacks.onOpenThread === "function") {
    const openBtn = el("button", "btn btn-quiet agent-forum-open-mail", "Open in Mail");
    openBtn.type = "button";
    openBtn.addEventListener("click", () => callbacks.onOpenThread?.(topic.threadId));
    headActions.append(openBtn);
  }

  function layoutHeader(wide) {
    setClassToggle(stageHead, "is-narrow", !wide);
    if (wide) return stageHead.replaceChildren(headMain, headActions);
    const mobileBar = el("div", "agents-stage-mobile-bar");
    const backBtn = el("button", "btn btn-quiet agents-back-btn");
    backBtn.type = "button";
    backBtn.setAttribute("aria-label", "Back to conversations");
    backBtn.append(makeBackIcon(), el("span", null, "Agents"));
    backBtn.addEventListener("click", () => callbacks.onSelectConversation?.(null));
    mobileBar.append(backBtn, headActions);
    stageHead.replaceChildren(mobileBar, headMain);
  }
  layoutHeader(wide);
  stage.append(stageHead);

  const stream = el("div", "exchange-stream agent-forum-stream");
  if (topic.threadId) stream.dataset.threadId = topic.threadId;
  const streamMap = new Map();
  const emptyRef = { node: null };
  reconcileForumStreamNodes(stream, streamMap, emptyRef, topic, {
    peerIndex,
    threadMessagesById,
    timelines,
    callbacks,
    container,
  });
  stage.append(stream);
  const pin = () => {
    if (stream.isConnected && stream.dataset.follow === 'true') stream.scrollTop = stream.scrollHeight;
  };
  const noteFollow = () => {
    const follow = String(stream.scrollHeight - stream.clientHeight - stream.scrollTop <= 2);
    // A new value of an attribute makes the browser match the styles again.
    if (stream.dataset.follow !== follow) stream.dataset.follow = follow;
  };
  stream.addEventListener('scroll', noteFollow, { passive: true });
  stream.dataset.follow = 'true';
  if (typeof ResizeObserver === 'function') {
    const size = new ResizeObserver(() => {
      if (!stream.isConnected) size.disconnect();
      else pin();
    });
    size.observe(stream);
  }

  let composer = null;
  if (canReplyToTopic(topic, callbacks)) {
    composer = renderForumComposer(topic.threadId, () => callbacks.onPostForumReply);
    // A trusted press or typing in the composer selects and chooses its topic at every
    // width (app.js, document listener). Focus alone (Tab) does not.
    stage.append(composer);
  }

  return {
    topicKey: topic.key,
    layoutHeader,
    headMain,
    headingSig: rosterSignature(topic,peerIndex),
    follow,
    postCountEl,
    headActions,
    stream,
    streamMap,
    emptyRef,
    composer,
  };
}

function updateFollow(button, thread) {
  const active = thread?.following === true;
  button.setAttribute('aria-pressed',String(active));
  button.textContent = active ? 'Following' : 'Follow';
  button.title = active ? 'Stop following this conversation' : 'Add to Following';
}

function matchesTopic(topic, filter) {
  switch (filter) {
    case 'unread': return topic.thread?.unread_for_human === true;
    case 'following': return topic.thread?.following === true;
    case 'direct': return topic.source === 'peer_pair';
    case 'unassigned': return topic.thread?.record?.state?.phase === 'waiting_agent'
      && (targetHandleOfThread(topic.thread) ?? 'any') === 'any';
    default: return true;
  }
}

function topicFilterControl(callbacks) {
  const select = el('select','topic-filter');
  select.setAttribute('aria-label','Filter conversations');
  for (const [key,title] of Object.entries(TOPIC_FILTERS)) {
    const item = el('option',null,title);
    item.value = key;
    select.append(item);
  }
  select.addEventListener('change',()=>callbacks.onFilterTopics(select.value));
  return select;
}

function findSelectedTopic(topics, selectedConversation, wide) {
  if (selectedConversation) {
    const match = topics.find(
      (t) =>
        t.key === selectedConversation ||
        t.key === `pair:${selectedConversation}` ||
        (t.threadId && (t.threadId === selectedConversation || `thread:${t.threadId}` === selectedConversation)),
    );
    if (match) return match;
  }
  return wide ? topics[0] || null : null;
}

function buildForumRailContent(rail, topics, activeTopic, selectedAgent, callbacks, focusKey) {
  if (topics.length === 0) {
    const empty = el("div", "agents-empty");
    empty.setAttribute("role", "status");
    if (selectedAgent) {
      empty.append(el("p", null, `No conversations with ${selectedAgent}.`));
    } else {
      empty.append(el("h2", null, "No conversations yet"));
    }
    rail.replaceChildren(empty);
    return;
  }
  const list = el("div", "convo-list forum-topic-list");
  let focusRow;
  for (const topic of topics) {
    const isCurrent = activeTopic?.key === topic.key;
    const row = el("button", `convo-row forum-topic-row ${isCurrent ? "is-selected" : ""}`);
    row.type = "button";
    row.dataset.convoKey = topic.key;
    if (focusKey === topic.key) focusRow = row;
    row.dataset.topicSource = topic.source;
    if (topic.thread?.unread_for_human) {
      row.dataset.unread = 'true';
      row.setAttribute('aria-description','Unread');
    }
    if (topic.threadId) row.dataset.threadId = topic.threadId;

    if (isCurrent) row.setAttribute("aria-current", "true");
    const body = el("span", "convo-row-body");
    const top = el("span", "convo-row-top");
    top.append(
      el("span", "forum-topic-title", topic.title),
      el("span", "mono-meta", formatAge(topic.lastAt)),
    );

    body.append(top);
    if (topic.preview) {
      const snippet = el('span', 'convo-snippet');
      if (topic.lastAuthor) snippet.append(el('span','topic-preview-writer',topic.lastAuthor + ': '));
      snippet.append(topic.preview);
      body.append(snippet);
    }
    const details = el('span', 'topic-byline');
    if (topic.contributors.length) details.append(contributorStack(topic.contributors));
    const count = topic.postCount;
    const message = topic.pendingCount ? topic.pendingCount + ' pending' :
      count + (count === 1 ? ' post' : ' posts');
    details.append(el('span', 'topic-posts', message));
    if (topic.statusLabel) details.append(el('span', 'forum-topic-status-pill', topic.statusLabel));
    body.append(details);
    row.append(body);
    row.addEventListener("click", () => callbacks.onSelectConversation?.(topic.key));
    list.append(row);
  }
  rail.replaceChildren(list);
  focusRow?.focus?.({ preventScroll: true });
}

function pageButton(parent, list, onMore) {
  if (!list || !parent) return;
  const failed = list.tag === 'Failed';
  let button = parent.querySelector('.activity-more');
  if (!failed && !list.next) {
    button?.remove();
    return;
  }
  if (!button) {
    button = el('button', 'btn btn-secondary activity-more');
    button.type = 'button';
    parent.append(button);
  }
  button.onclick = onMore;
  button.disabled = list.tag === 'Loading';
  button.textContent = failed ? 'Retry activity' : (button.disabled ? 'Loading…' : 'Load older activity');
}

function patchFeed(st, items, selectedAgent, peerIndex) {
  if (st.renderedMode !== 'feed' || st.feed?.filter !== selectedAgent) {
    const wrap = el('div','agents-feed-wrap');
    const stream = el('div','exchange-stream');
    const empty = el('div','empty-state','No agent activity yet.');
    wrap.append(stream, empty);
    st.bodySlot.replaceChildren(wrap);
    st.feed = {wrap, stream, empty, filter:selectedAgent, cards:new Map()};
  }
  st.renderedMode = 'feed';
  st.forumState = null;
  const {stream, empty, cards} = st.feed;
  empty.hidden = items.length > 0;
  stream.hidden = !items.length;
  const active = new Set(items.map(item=>item.id));
  for (const [id, {node}] of cards) {
    if (active.has(id)) continue;
    removeChildSafe(stream,node);
    cards.delete(id);
  }
  for (const [index,item] of items.entries()) {
    const sig = JSON.stringify([item,peerIndex.get(item.from_handle)?.workspace]);
    let rec = cards.get(item.id);
    if (!rec || rec.sig !== sig) {
      if (rec) removeChildSafe(stream, rec.node);
      const node = renderActivityCard(item, {onOpenThread:tid=>st.callbacks.onOpenThread?.(tid),peerIndex});
      node.dataset.timelineKey = 'activity:' + item.id;
      rec = {node,sig};
      cards.set(item.id,rec);
    }
    if (stream.children[index] !== rec.node) insertChildAtSafe(stream,rec.node,index);
  }
}

/**
 * Render or incrementally reconcile the Interactive Agents Workspace into `container`.
 * Preserves live carousel state, topic scroll, and active forum reply composer across SSE updates.
 */
export function renderAgentsWorkspace(
  container,
  {
    peers = [],
    activity = [],
    activityList,
    onMoreActivity,
    threads = [],
    mode = "conversations",
    topicFilter = 'all',
    onFilterTopics,
    onFollowTopic,
    selectedAgent = null,
    selectedConversation = null,
    linkHold = { tag: 'None' },
    highlightedAgent = null,
    threadMessagesById = null,
    timelines = {},
    wide = true,
    onToggleAgent,
    onSetMode,
    onSelectConversation,
    onOpenThread,
    onLoadThread,
    onPostForumReply,
    onToggleReaction,
  },
) {
  const nowSecs = Math.floor(Date.now() / 1000);
  const livePeers = filterLivePeers(peers);
  const peerIndex = buildPeerIndex(peers);
  const allTopics = buildUnifiedForumTopics({ threads, activity, selectedAgent, threadMessagesById });
  // Assignments are not conversations. Keep explicit thread selections available for a first reply.
  const topics = allTopics.filter(topic => topic.postCount > 0 && matchesTopic(topic,topicFilter));

  const existing = container._agentsState;
  const canReuseShell = Boolean(
    existing &&
      existing.wrap &&
      container.children &&
      container.children[0] === existing.wrap,
  );

  let st;
  if (canReuseShell) {
    st = existing;
    st.callbacks.onFilterTopics = onFilterTopics;
    st.callbacks.onFollowTopic = onFollowTopic;
    st.callbacks.onToggleAgent = onToggleAgent;
    st.callbacks.onSetMode = onSetMode;
    st.callbacks.onSelectConversation = onSelectConversation;
    st.callbacks.onOpenThread = onOpenThread;
    st.callbacks.onLoadThread = onLoadThread;
    st.callbacks.onPostForumReply = onPostForumReply;
    st.callbacks.onToggleReaction = onToggleReaction;
  } else {
    closeActiveReactionPicker();
    if (typeof container._fleetCarouselCleanup === "function") {
      container._fleetCarouselCleanup();
      container._fleetCarouselCleanup = null;
    }

    const callbacks = {
      onFilterTopics, onFollowTopic,
      onToggleAgent,
      onSetMode,
      onSelectConversation,
      onOpenThread,
      onLoadThread,
      onPostForumReply,
      onToggleReaction,
    };

    const wrap = el("div", "agents-workspace");
    const fleetSection = el("section", "fleet-strip-wrap");
    fleetSection.setAttribute("aria-label", "Live agents");

    const modeBar = el("div", "agents-mode-bar");
    const seg = el("div", "segmented agents-mode-toggle");
    seg.setAttribute("role", "tablist");
    seg.setAttribute("aria-label", "Agents view mode");

    const forumBtn = el("button", "btn btn-quiet agents-mode-btn", "Conversations");
    forumBtn.type = "button";
    forumBtn.setAttribute("role", "tab");
    forumBtn.dataset.agentsMode = "conversations";
    forumBtn.addEventListener("click", () => callbacks.onSetMode?.("conversations"));

    const streamBtn = el("button", "btn btn-quiet agents-mode-btn", "Stream");
    streamBtn.type = "button";
    streamBtn.setAttribute("role", "tab");
    streamBtn.dataset.agentsMode = "feed";
    streamBtn.addEventListener("click", () => callbacks.onSetMode?.("feed"));

    seg.append(forumBtn, streamBtn);
    const rightMeta = el("div", "agents-mode-meta");
    modeBar.append(seg, rightMeta);

    const bodySlot = el("div", "agents-body-slot");
    wrap.append(fleetSection, modeBar, bodySlot);
    container.replaceChildren(wrap);

    st = {
      wrap,
      fleetSection,
      modeBar,
      forumBtn,
      streamBtn,
      rightMeta,
      bodySlot,
      callbacks,
      fleetStructSig: null,
      modeMetaSig: null,
      renderedMode: null,
      feedStream: null,
      feed: null,
      forumState: null,
    };
    container._agentsState = st;
  }

  // Keep the focused filter chip mounted. Later carousel copies need the current selection.
  st.selectedAgent = selectedAgent;
  const fleetStructSig = livePeers.map((p) => {
    const h = String(p.handle || p.name || p.address || "agent");
    return `${h}:${activeLeaseCountFor(p, threads)}:${p.model || ""}:${p.harness || ""}:${formatPeerPath(p)}:${p.machine || ""}`;
  }).join("|");

  if (fleetStructSig !== st.fleetStructSig) {
    st.fleetStructSig = fleetStructSig;
    if (typeof container._fleetCarouselCleanup === "function") {
      container._fleetCarouselCleanup();
      container._fleetCarouselCleanup = null;
    }

    if (livePeers.length === 0) {
      st.fleetSection.replaceChildren();
      st.strip = null;
      st.primaryGroup = null;
      st.carouselCtrl = null;
    } else {
      const strip = el("div", "fleet-strip");
      const primaryGroup = el("div", "fleet-carousel-group");
      primaryGroup.dataset.carouselPrimary = "true";
      const onToggle = (h) => st.callbacks.onToggleAgent?.(h);
      for (const peer of livePeers) {
        primaryGroup.append(
          buildAgentChip(peer, { selectedAgent, threads, onToggleAgent: onToggle, nowSecs, isClone: false }),
        );
      }
      strip.append(primaryGroup);
      st.fleetSection.replaceChildren(strip);
      st.strip = strip;
      st.primaryGroup = primaryGroup;

      const buildCloneGroup = () => {
        const cloneGroup = el("div", "fleet-carousel-group");
        cloneGroup.dataset.carouselCloneGroup = "true";
        cloneGroup.setAttribute("aria-hidden", "true");
        for (const peer of livePeers) {
          cloneGroup.append(
            buildAgentChip(peer, { selectedAgent: st.selectedAgent, threads, onToggleAgent: onToggle, nowSecs, isClone: true }),
          );
        }
        return cloneGroup;
      };

      st.carouselCtrl = attachFleetCarousel(
        container,
        st.fleetSection,
        strip,
        primaryGroup,
        livePeers,
        highlightedAgent,
        buildCloneGroup,
      );
    }
  } else if (st.primaryGroup) {
    // Patch activity stats, tiers, datasets, and highlight pulse IN PLACE across primary AND clones!
    const peerByHandle = new Map();
    for (const peer of livePeers) {
      const handle = String(peer.handle || peer.name || peer.address || "agent");
      peerByHandle.set(handle, peer);
    }
    const groups = st.strip ? [...(st.strip.children || [])] : [st.primaryGroup];
    for (const grp of groups) {
      for (const card of grp.children || []) {
        const handle = card?.dataset?.agentHandle;
        if (!handle) continue;
        const peer = peerByHandle.get(handle);
        if (!peer) continue;
        const selected = handle === selectedAgent;
        setClassToggle(card, "is-active", selected);
        card.setAttribute("aria-pressed", String(selected));
        const tier = classifyAgentActivityTier(peer, nowSecs);
        if (card.dataset.activityTier !== tier) card.dataset.activityTier = tier;
        const span = card._activitySpan || (typeof card.querySelector === "function" ? card.querySelector("[data-last-activity-at]") : null);
        if (span) {
          const nextTs = Number(peer.last_activity_at) > 0 ? String(peer.last_activity_at) : "";
          const nextStatus = String(peer.status || "online");
          const nextText = formatActivityStat(peer, nowSecs);
          if (span.dataset.lastActivityAt !== nextTs) span.dataset.lastActivityAt = nextTs;
          if (span.dataset.peerStatus !== nextStatus) span.dataset.peerStatus = nextStatus;
          if (span.textContent !== nextText) span.textContent = nextText;
        }
        setClassToggle(card, "is-activity-pulse", highlightedAgent === handle);
      }
    }
    st.carouselCtrl?.updatePeers(livePeers, highlightedAgent);
  }

  // 2. Reconcile Mode Bar
  setClassToggle(st.forumBtn, "is-active", mode === "conversations");
  st.forumBtn.setAttribute("aria-selected", mode === "conversations" ? "true" : "false");
  setClassToggle(st.streamBtn, "is-active", mode === "feed");
  st.streamBtn.setAttribute("aria-selected", mode === "feed" ? "true" : "false");

  st.fleetSection.hidden = livePeers.length === 0;
  const nextMetaSig = `${selectedAgent || ""}|${livePeers.length}`;
  if (nextMetaSig !== st.modeMetaSig) {
    st.modeMetaSig = nextMetaSig;
    if (selectedAgent) {
      const clearBtn = el("button", "btn btn-quiet agents-clear-filter-btn");
      clearBtn.type = "button";
      clearBtn.append(el("span", null, selectedAgent));
      clearBtn.title = `Clear filter for ${selectedAgent}`;
      clearBtn.setAttribute("aria-label", clearBtn.title);
      clearBtn.addEventListener("click", () => st.callbacks.onToggleAgent?.(null));
      st.rightMeta.replaceChildren(clearBtn);
    } else {
      st.rightMeta.replaceChildren(el("span", "agents-stat-item", livePeers.length ? `${livePeers.length} online` : "No agents online"));
    }
  }

  // 3. Stream Mode
  if (mode === "feed") {
    const updates = filterActivityByAgent(activity, selectedAgent);
    updates.sort((a, b) => byTime(b.reply ?? b, a.reply ?? a));
    patchFeed(st, updates, selectedAgent, peerIndex);
    pageButton(st.feed.wrap, activityList, onMoreActivity);
    return;
  }

  // 4. Unified Private Agent Forum Mode (with surgical stage/composer preservation!)
  // Keep the default desktop conversation open when another thread moves to the top.
  const previous = wide && st.forumState?.selectedAgent === selectedAgent && st.forumState?.filter === topicFilter
    ? st.forumState.stageCtrl?.topicKey : null;
  const activeTopic = linkHold.tag !== 'None' ? null :
    findSelectedTopic(allTopics, selectedConversation, false) || findSelectedTopic(topics, previous, wide);
  const showRail = wide || !activeTopic;
  const showStage = Boolean(activeTopic);

  const nextRailSig = `${selectedAgent || ""}|${activeTopic?.key || ""}|${topics
    .map((t) => JSON.stringify([t.key, t.thread?.unread_for_human, t.title, t.lastAuthor, t.contributors, t.postCount, t.pendingCount, t.statusLabel, t.lastAt, t.preview]))
    .join(";")}`;

  // Resize around the active topic, never through its editor or message nodes.
  if (!st.forumState) {
    st.renderedMode = "conversations";
    st.feed = null;
    st.forumState = { split: el("div"), wide };
    st.bodySlot.replaceChildren(st.forumState.split);
  }
  const fs = st.forumState;
  const resized = fs.wide !== wide;
  fs.wide = wide;
  fs.selectedAgent = selectedAgent;
  fs.filter = topicFilter;
  fs.split.className = `agents-split ${wide ? "is-wide" : "is-narrow"}`;
  if (!showRail) {
    removeChildSafe(fs.split, fs.rail);
    fs.rail = null;
  } else if (!fs.rail || fs.railSig !== nextRailSig) {
    if (!fs.rail) {
      fs.rail = el("aside", "agents-rail");
      fs.rail.setAttribute("aria-label", "Conversations");
      if (onFilterTopics) {
        fs.filterSelect = topicFilterControl(st.callbacks);
        const picker = el('label','topic-filter-wrap');
        picker.append(fs.filterSelect);
        fs.rail.append(picker);
      }
      fs.rows = el('div','topic-results');
      fs.rail.append(fs.rows);
      insertChildAtSafe(fs.split, fs.rail, 0);
    }
    const focusKey = !wide && !resized && fs.stageCtrl ? fs.stageCtrl.topicKey : document.activeElement?.dataset?.convoKey;
    buildForumRailContent(fs.rows, topics, activeTopic, selectedAgent, st.callbacks, focusKey);
    fs.railSig = nextRailSig;
  }
  if (showRail) pageButton(fs.rail, activityList, onMoreActivity);
  if (showRail && fs.filterSelect) fs.filterSelect.value = topicFilter;

  if (!showStage) {
    removeChildSafe(fs.split, fs.stage);
    fs.stage = fs.stageCtrl = null;
    return;
  }
  const ctrl = fs.stageCtrl;
  const options = { wide, peerIndex, threadMessagesById, timelines, callbacks: st.callbacks, container };
  if (ctrl?.topicKey !== activeTopic.key || Boolean(ctrl.composer) !== canReplyToTopic(activeTopic, st.callbacks)) {
    if (!fs.stage) {
      fs.stage = el("section", "agents-stage");
      fs.stage.setAttribute("aria-label", "Conversation");
      fs.split.append(fs.stage);
    }
    fs.stage.replaceChildren();
    fs.stageCtrl = renderForumTopicStage(fs.stage, activeTopic, options);
    if (wide && ctrl && ctrl.topicKey !== activeTopic.key) {
      const pane = fs.stage.closest?.('.detail-pane');
      if (pane) {
        const top = fs.stage.getBoundingClientRect().top - pane.getBoundingClientRect().top;
        if (top < 0) pane.scrollTop += top - 12;
      }
    }
    if (!wide && !ctrl) fs.stage.querySelector?.(".agents-back-btn")?.focus({ preventScroll: true });
    return;
  }

  if (resized) ctrl.layoutHeader(wide);
  if (ctrl.follow) updateFollow(ctrl.follow, activeTopic.thread);
  const headingSig = rosterSignature(activeTopic,peerIndex);
  if (ctrl.headingSig !== headingSig) {
    updateForumHeading(ctrl.headMain, activeTopic, peerIndex);
    ctrl.headingSig = headingSig;
  }
  const count = activeTopic.postCount;
  ctrl.postCountEl.hidden = count <= 0;
  const text = count > 0 ? `${count} ${count === 1 ? "post" : "posts"}` : "";
  if (ctrl.postCountEl.textContent !== text) ctrl.postCountEl.textContent = text;
  reconcileForumStreamNodes(ctrl.stream, ctrl.streamMap, ctrl.emptyRef, activeTopic, options);
}
