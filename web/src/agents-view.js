// Interactive Agents Workspace: Live Fleet Strip, Peer Conversations, Active Agent Threads, and Live Feed.
// Warm Paper / Quiet Console styling, zero emoji chrome, >= 44px touch targets, zero "0" badges.

import { createAvatarNode } from "./avatars.js";
import { renderMarkdownFragment } from "./renderers.js";

const SVG_NS = "http://www.w3.org/2000/svg";

function el(tag, cls, text) {
  const node = document.createElement(tag);
  if (cls) node.className = cls;
  if (text != null) node.textContent = text;
  return node;
}

function formatAge(epochSecs) {
  if (!epochSecs) return "";
  const delta = Math.max(0, Math.floor(Date.now() / 1000) - epochSecs);
  if (delta < 60) return "now";
  if (delta < 3600) return `${Math.floor(delta / 60)}m`;
  if (delta < 86400) return `${Math.floor(delta / 3600)}h`;
  return `${Math.floor(delta / 86400)}d`;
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
    // claim / lease lock-in mark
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
  path.setAttribute("stroke-width", "1.6");
  path.setAttribute("stroke-linecap", "round");
  path.setAttribute("stroke-linejoin", "round");
  svg.append(path);
  return svg;
}

function stripMarkdownPreview(text) {
  return String(text || "")
    .replace(/`([^`]+)`/g, "$1")
    .replace(/\*\*([^*]+)\*\*/g, "$1")
    .replace(/\s+/g, " ")
    .trim();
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
  const replyRaw = raw.reply && typeof raw.reply === "object" ? raw.reply : null;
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

  const isHumanHandle = (h) => h === "owner" || h === "you";

  return {
    id: String(raw.id || `act-${idx}`),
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
    status:
      raw.status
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
  for (const item of normalized) {
    if (item.kind === "ask" && item.ask_id) {
      asksById.set(item.ask_id, item);
    }
  }

  const paired = [];
  for (const item of normalized) {
    if (item.kind === "reply" && item.ask_id && asksById.has(item.ask_id)) {
      const parent = asksById.get(item.ask_id);
      const latencyMs =
        item.latency_ms ??
        (item.at && parent.at && item.at >= parent.at ? (item.at - parent.at) * 1000 : null);
      parent.reply = {
        id: item.id,
        at: item.at,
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
    if (item.kind === "ask_failed" && item.ask_id && asksById.has(item.ask_id)) {
      const parent = asksById.get(item.ask_id);
      parent.status = "failed";
      parent.failure_reason = item.body || "Ask failed";
      continue;
    }
    paired.push(item);
  }

  paired.sort((a, b) => a.at - b.at);
  return { peers, items: paired };
}

export function pairKeyOf(a, b) {
  return [String(a || ""), String(b || "")].sort().join("::");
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
    if (!item.from_handle || !item.to_handle) continue;
    if (item.from_via === "human" || item.to_via === "human") continue;
    if (item.kind !== "ask" && item.kind !== "ask_failed" && item.kind !== "send" && item.kind !== "handoff") continue;

    const key = pairKeyOf(item.from_handle, item.to_handle);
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
    if (itemLatestAt >= convo.lastAt) {
      convo.lastAt = itemLatestAt;
      convo.lastSnippet = stripMarkdownPreview(item.reply?.body || item.body);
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

function activeLeaseCountFor(peer, threads) {
  if (typeof peer.active_leases === "number") return peer.active_leases;
  const handle = peer.handle || peer.name || peer.address;
  let count = 0;
  for (const t of threads || []) {
    if (!t || t.trashed_at != null) continue;
    if (t.record?.state?.phase === "working" && (t.owner_handle === handle || t.record?.state?.owner === handle)) {
      count += 1;
    }
  }
  return count;
}

function renderActivityCard(item, { onOpenThread }) {
  if (item.kind === "ask" || item.kind === "ask_failed") {
    const card = el("article", "ask-card");
    card.dataset.activityId = item.id;

    const head = el("div", "exchange-head");
    const who = el("div", "exchange-who");
    who.append(
      createAvatarNode(item.from_handle, item.from_via, 28),
      el("span", "exchange-handle", item.from_handle),
    );
    if (item.to_handle) {
      who.append(el("span", "exchange-arrow", "→"), el("span", "exchange-handle", item.to_handle));
    }

    const meta = el("div", "exchange-meta");
    const status = item.kind === "ask_failed" ? "failed" : item.status || (item.reply ? "replied" : "pending");
    const latency = formatLatency(item.latency_ms);
    const statusText =
      status === "replied"
        ? latency
          ? `Replied · ${latency}`
          : "Replied"
        : status === "failed"
          ? "Failed"
          : "Pending";
    const statusCls =
      status === "replied"
        ? "ask-status-replied"
        : status === "failed"
          ? "ask-status-failed"
          : "ask-status-pending";
    meta.append(
      el("span", `ask-status-pill ${statusCls}`, statusText),
      el("span", "mono-meta", formatAge(item.at)),
    );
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
      rWho.append(
        createAvatarNode(item.reply.from_handle, item.reply.from_via, 24),
        el("span", "exchange-handle", item.reply.from_handle),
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

  if (item.kind === "send") {
    const card = el("article", "send-card");
    card.dataset.activityId = item.id;

    const head = el("div", "exchange-head");
    const who = el("div", "exchange-who");
    who.append(
      createAvatarNode(item.from_handle, item.from_via, 28),
      el("span", "exchange-handle", item.from_handle),
    );
    if (item.to_handle) {
      who.append(el("span", "exchange-arrow", "→"), el("span", "exchange-handle", item.to_handle));
    }
    const meta = el("div", "exchange-meta");
    meta.append(el("span", "exchange-kind-tag", "Send"), el("span", "mono-meta", formatAge(item.at)));
    head.append(who, meta);

    const body = el("div", "exchange-body");
    body.append(renderMarkdownFragment(item.body));
    card.append(head, body);

    if (item.thread_id) {
      const linkRow = el("div", "exchange-thread-ref");
      const linkBtn = el("button", "btn btn-quiet activity-thread-link", item.thread_title || "Open thread");
      linkBtn.type = "button";
      linkBtn.addEventListener("click", () => onOpenThread?.(item.thread_id));
      linkRow.append(linkBtn);
      card.append(linkRow);
    }

    return card;
  }

  // Inline chronological event row (claim, handoff, form_answered)
  const row = el("div", "activity-event-row");
  row.dataset.activityId = item.id;
  row.dataset.eventKind = item.kind;

  const main = el("div", "activity-event-main");
  main.append(makeEventIcon(item.kind));
  main.append(el("span", "exchange-handle", item.from_handle));

  let verb = "updated";
  if (item.kind === "claim") {
    verb = "claimed";
  } else if (item.kind === "handoff") {
    verb = item.to_handle ? `handed off to ${item.to_handle}` : "handed off";
  } else if (item.kind === "form_answered") {
    verb =
      item.from_via === "human" || item.from_handle === "you" || item.from_handle === "owner"
        ? "answered form on"
        : "picked up form answer on";
  }
  main.append(el("span", "meta-text", verb));

  if (item.thread_id) {
    const threadBtn = el("button", "btn btn-quiet activity-thread-link", item.thread_title || item.thread_id);
    threadBtn.type = "button";
    threadBtn.addEventListener("click", () => onOpenThread?.(item.thread_id));
    main.append(threadBtn);
  } else if (item.body) {
    main.append(el("span", "meta-text", item.body));
  }

  row.append(main, el("span", "mono-meta", formatAge(item.at)));
  return row;
}

/**
 * Render the complete Interactive Agents Workspace into `container`.
 */
export function renderAgentsWorkspace(
  container,
  {
    peers = [],
    activity = [],
    threads = [],
    mode = "conversations",
    selectedAgent = null,
    selectedConversation = null,
    wide = true,
    onToggleAgent,
    onSetMode,
    onSelectConversation,
    onOpenThread,
  },
) {
  const wrap = el("div", "agents-workspace");

  // 1. Live Fleet Strip
  const fleetSection = el("section", "fleet-strip-wrap");
  fleetSection.setAttribute("aria-label", "Agent fleet");

  if (peers.length === 0) {
    fleetSection.append(el("p", "meta-text fleet-empty", "No agents registered yet."));
  } else {
    const strip = el("div", "fleet-strip");
    for (const peer of peers) {
      const handle = peer.handle || peer.name || peer.address;
      const isSelected = selectedAgent === handle;
      const leases = activeLeaseCountFor(peer, threads);
      const status = peer.status || "offline";

      const chip = el("button", `agent-chip ${isSelected ? "is-active" : ""}`);
      chip.type = "button";
      chip.dataset.agentHandle = handle;
      chip.setAttribute("aria-pressed", isSelected ? "true" : "false");

      chip.append(createAvatarNode(handle, "agent", 28));

      const body = el("span", "agent-chip-body");
      const top = el("span", "agent-chip-top");
      const dot = el("span", `agent-status-dot is-${status}`);
      dot.setAttribute("aria-label", status);
      top.append(dot, el("span", "agent-chip-handle", handle));
      if (leases > 0) {
        top.append(el("span", "agent-lease-pill", leases === 1 ? "1 lease" : `${leases} leases`));
      }

      const loc = [peer.machine, peer.cwd].filter(Boolean).join(" · ") || peer.address || "";
      body.append(top, el("span", "agent-chip-sub", loc));
      chip.append(body);

      chip.addEventListener("click", () => onToggleAgent?.(handle));
      strip.append(chip);
    }
    fleetSection.append(strip);
  }
  wrap.append(fleetSection);

  // 2. Mode Toggle Bar
  const modeBar = el("div", "agents-mode-bar");
  const seg = el("div", "segmented agents-mode-toggle");
  seg.setAttribute("role", "tablist");
  seg.setAttribute("aria-label", "Agents view mode");

  const convBtn = el("button", `btn btn-quiet agents-mode-btn ${mode === "conversations" ? "is-active" : ""}`, "Conversations");
  convBtn.type = "button";
  convBtn.setAttribute("role", "tab");
  convBtn.setAttribute("aria-selected", mode === "conversations" ? "true" : "false");
  convBtn.dataset.agentsMode = "conversations";
  convBtn.addEventListener("click", () => onSetMode?.("conversations"));

  const feedBtn = el("button", `btn btn-quiet agents-mode-btn ${mode === "feed" ? "is-active" : ""}`, "Live feed");
  feedBtn.type = "button";
  feedBtn.setAttribute("role", "tab");
  feedBtn.setAttribute("aria-selected", mode === "feed" ? "true" : "false");
  feedBtn.dataset.agentsMode = "feed";
  feedBtn.addEventListener("click", () => onSetMode?.("feed"));

  seg.append(convBtn, feedBtn);
  modeBar.append(seg);

  const rightMeta = el("div", "agents-mode-meta");
  if (selectedAgent) {
    const clearBtn = el("button", "btn btn-quiet agents-clear-filter-btn", `Filtered: ${selectedAgent} ×`);
    clearBtn.type = "button";
    clearBtn.addEventListener("click", () => onToggleAgent?.(null));
    rightMeta.append(clearBtn);
  } else {
    const onlineCount = peers.filter((p) => p.status === "online").length;
    const activeThreads = filterAgentThreads(threads, null).length;
    const parts = [];
    if (onlineCount > 0) parts.push(`${onlineCount} online`);
    if (activeThreads > 0) parts.push(`${activeThreads} active ${activeThreads === 1 ? "thread" : "threads"}`);
    if (parts.length > 0) {
      rightMeta.append(el("span", "mono-meta", parts.join(" · ")));
    }
  }
  modeBar.append(rightMeta);
  wrap.append(modeBar);

  // 3. Main Body (Conversations split workspace OR Live feed)
  const conversations = groupPeerConversations(activity, selectedAgent);
  const agentThreads = filterAgentThreads(threads, selectedAgent);

  if (mode === "feed") {
    const feedWrap = el("div", "agents-feed-wrap");
    const feedItems = filterActivityByAgent(activity, selectedAgent).sort((a, b) => b.at - a.at);
    if (feedItems.length === 0) {
      feedWrap.append(el("div", "empty-state", "No agent activity recorded yet."));
    } else {
      const stream = el("div", "exchange-stream");
      for (const item of feedItems) {
        stream.append(renderActivityCard(item, { onOpenThread }));
      }
      feedWrap.append(stream);
    }
    wrap.append(feedWrap);
    container.replaceChildren(wrap);
    return;
  }

  // Conversations mode
  const activeConvo =
    conversations.find((c) => c.key === selectedConversation) ||
    (wide ? conversations[0] || null : null);

  const split = el("div", `agents-split ${wide ? "is-wide" : "is-narrow"}`);

  // Mobile drill-down: show rail when no conversation selected, or stage when one is selected.
  const showRail = wide || !activeConvo;
  const showStage = wide || Boolean(activeConvo);

  if (showRail) {
    const rail = el("aside", "agents-rail");
    rail.setAttribute("aria-label", "Peer conversations and agent threads");

    const peerHeading = el("h3", "agents-rail-heading", "Peer conversations");
    rail.append(peerHeading);

    if (conversations.length === 0) {
      rail.append(el("p", "meta-text agents-rail-empty", "No direct peer exchanges yet."));
    } else {
      const convoList = el("div", "convo-list");
      for (const convo of conversations) {
        const isCurrent = activeConvo?.key === convo.key;
        const btn = el("button", `convo-row ${isCurrent ? "is-selected" : ""}`);
        btn.type = "button";
        btn.dataset.convoKey = convo.key;

        const pairAvatars = el("span", "convo-avatar-pair");
        pairAvatars.append(
          createAvatarNode(convo.handles[0], "agent", 24),
          createAvatarNode(convo.handles[1], "agent", 24),
        );

        const body = el("span", "convo-row-body");
        const top = el("span", "convo-row-top");
        top.append(
          el("span", "convo-pair-title", convo.title),
          el("span", "mono-meta", formatAge(convo.lastAt)),
        );

        const snippet = el("span", "convo-snippet", convo.lastSnippet || "Direct exchange");

        const badges = el("span", "convo-row-badges");
        if (convo.items.length > 0) {
          badges.append(
            el("span", "mono-meta", `${convo.items.length} ${convo.items.length === 1 ? "exchange" : "exchanges"}`),
          );
        }
        if (convo.pendingAsks > 0) {
          badges.append(
            el(
              "span",
              "convo-pending-pill",
              convo.pendingAsks === 1 ? "1 pending ask" : `${convo.pendingAsks} pending asks`,
            ),
          );
        }

        body.append(top, snippet, badges);
        btn.append(pairAvatars, body);
        btn.addEventListener("click", () => onSelectConversation?.(convo.key));
        convoList.append(btn);
      }
      rail.append(convoList);
    }

    const threadsHeading = el("h3", "agents-rail-heading", "Active agent threads");
    rail.append(threadsHeading);

    if (agentThreads.length === 0) {
      rail.append(el("p", "meta-text agents-rail-empty", "No active agent threads right now."));
    } else {
      const tList = el("div", "agent-thread-list");
      for (const t of agentThreads) {
        const row = el("button", "agent-thread-row");
        row.type = "button";
        row.dataset.threadId = t.id;

        const top = el("span", "convo-row-top");
        top.append(el("span", "agent-thread-title", t.title), el("span", "mono-meta", formatAge(t.updated_at)));

        const phase = t.record?.state?.phase;
        let phaseLabel = "Active work";
        if (phase === "working") {
          const owner = t.owner_handle || t.record?.state?.owner || "agent";
          phaseLabel = `Active work · ${owner}`;
        } else if (phase === "waiting_agent") {
          const tgt = t.record?.state?.target;
          const tgtLabel = typeof tgt === "string" ? tgt : tgt?.agent || "any agent";
          phaseLabel = `Waiting on ${tgtLabel}`;
        }

        row.append(top, el("span", "meta-status meta-status-agent", phaseLabel));
        row.addEventListener("click", () => onOpenThread?.(t.id));
        tList.append(row);
      }
      rail.append(tList);
    }

    split.append(rail);
  }

  if (showStage) {
    const stage = el("section", "agents-stage");
    stage.setAttribute("aria-label", "Conversation stream");

    if (!activeConvo) {
      stage.append(el("div", "empty-state", "No peer conversations yet."));
    } else {
      const stageHead = el("header", "agents-stage-head");
      const left = el("div", "agents-stage-title-group");

      if (!wide) {
        const backBtn = el("button", "btn btn-quiet agents-back-btn");
        backBtn.type = "button";
        backBtn.setAttribute("aria-label", "Back to conversations");
        backBtn.append(makeBackIcon(), el("span", null, "Conversations"));
        backBtn.addEventListener("click", () => onSelectConversation?.(null));
        left.append(backBtn);
      }

      const pairAvatars = el("span", "convo-avatar-pair");
      pairAvatars.append(
        createAvatarNode(activeConvo.handles[0], "agent", 24),
        createAvatarNode(activeConvo.handles[1], "agent", 24),
      );
      left.append(pairAvatars, el("h2", "agents-stage-title", activeConvo.title));
      stageHead.append(
        left,
        el(
          "span",
          "mono-meta",
          `${activeConvo.items.length} ${activeConvo.items.length === 1 ? "exchange" : "exchanges"}`,
        ),
      );
      stage.append(stageHead);

      // Interleave this pair's exchanges with related thread events (claim / form_answered) involving either peer
      const pairSet = new Set(activeConvo.handles);
      const relatedEvents = (activity || []).filter(
        (it) =>
          (it.kind === "claim" || it.kind === "form_answered") &&
          pairSet.has(it.from_handle),
      );
      const combined = [...activeConvo.items, ...relatedEvents].sort((a, b) => a.at - b.at);

      const stream = el("div", "exchange-stream");
      for (const item of combined) {
        stream.append(renderActivityCard(item, { onOpenThread }));
      }
      stage.append(stream);
    }

    split.append(stage);
  }

  wrap.append(split);
  container.replaceChildren(wrap);
}
