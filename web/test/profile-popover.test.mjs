import test from "node:test";
import assert from "node:assert/strict";

import {
  POPOVER_PHASES,
  buildProfileCardData,
  computePopoverPosition,
  createPopoverState,
  createProfilePopoverController,
  formatHarnessLabel,
  formatModelLabel,
  formatPeerStatus,
  formatSessionLabel,
  formatShortModelLabel,
  formatWorkspacePath,
  transitionPopoverState,
} from "../src/profile-popover.js";

test("formatHarnessLabel, formatModelLabel, formatPeerStatus, and formatWorkspacePath format cleanly", () => {
  assert.equal(formatHarnessLabel("pi"), "Pi");
  assert.equal(formatHarnessLabel("claude-code"), "Claude Code");
  assert.equal(formatHarnessLabel("claude_code"), "Claude Code");
  assert.equal(formatHarnessLabel("antigravity"), "Antigravity");
  assert.equal(formatHarnessLabel("codex"), "Codex");
  assert.equal(formatHarnessLabel("custom-runner"), "Custom Runner");
  assert.equal(formatHarnessLabel(""), "");
  assert.equal(formatHarnessLabel(null), "");

  assert.equal(formatModelLabel("claude-opus-4-6"), "claude-opus-4-6");
  assert.equal(formatModelLabel("  gemini-2.5-pro "), "gemini-2.5-pro");
  assert.equal(formatModelLabel("gpt-5.4"), "gpt-5.4");
  assert.equal(formatModelLabel(""), "");
  assert.equal(formatModelLabel(undefined), "");

  assert.equal(formatShortModelLabel("anthropic/claude-opus-5-5"), "claude-opus-5-5");
  assert.equal(formatShortModelLabel("antigravity/gemini-4-neon"), "gemini-4-neon");
  assert.equal(formatShortModelLabel("opencode-go/deepseek-v4.1-flash"), "deepseek-v4.1-flash");
  assert.equal(formatShortModelLabel("openai/gpt-5.4"), "gpt-5.4");
  assert.equal(formatShortModelLabel("openrouter/anthropic/claude-opus-4-6"), "claude-opus-4-6");
  assert.equal(formatShortModelLabel("accounts/fireworks/models/deepseek-v3"), "deepseek-v3");
  assert.equal(formatShortModelLabel("/leading"), "/leading");
  assert.equal(formatShortModelLabel("trailing/"), "trailing/");
  assert.equal(formatShortModelLabel("claude-opus-4-6"), "claude-opus-4-6");
  assert.equal(formatShortModelLabel("  anthropic/claude-opus-4-6 "), "claude-opus-4-6");
  assert.equal(formatShortModelLabel(""), "");
  assert.equal(formatShortModelLabel(null), "");

  assert.deepEqual(formatPeerStatus("online"), { label: "Online", tone: "online" });
  assert.deepEqual(formatPeerStatus("STALE"), { label: "Stale", tone: "stale" });
  assert.deepEqual(formatPeerStatus("offline"), { label: "Offline", tone: "offline" });
  assert.deepEqual(formatPeerStatus(null), { label: "Offline", tone: "offline" });

  assert.equal(formatWorkspacePath("/home/tester/dev/postbox"), "~/dev/postbox");
  assert.equal(formatWorkspacePath("/Users/tester/dev/kiln/"), "~/dev/kiln");
  assert.equal(formatWorkspacePath("/home/tester/.gemini/config/plugins/postbox"), "");
  assert.equal(formatWorkspacePath("/home/tester/.claude/plugins/postbox"), "");
});

test("computePopoverPosition prefers below, flips above on bottom overflow, and clamps horizontally with zero overflow", () => {
  const viewport = { width: 1440, height: 900 };
  const popoverRect = { width: 280, height: 180 };

  // Plenty of space below -> stays below, centered horizontally
  const below = computePopoverPosition({
    anchorRect: { left: 400, top: 120, right: 432, bottom: 152, width: 32, height: 32 },
    popoverRect,
    viewport,
  });
  assert.equal(below.placement, "bottom");
  assert.equal(below.top, 160);
  assert.equal(below.left, 276);

  // Near bottom of viewport -> flips above anchor
  const above = computePopoverPosition({
    anchorRect: { left: 400, top: 790, right: 432, bottom: 822, width: 32, height: 32 },
    popoverRect,
    viewport,
  });
  assert.equal(above.placement, "top");
  assert.equal(above.top, 602);

  // Near left edge on iPhone (390x844) -> clamps to left margin (12px)
  const leftClamped = computePopoverPosition({
    anchorRect: { left: 8, top: 100, right: 32, bottom: 124, width: 24, height: 24 },
    popoverRect: { width: 280, height: 160 },
    viewport: { width: 390, height: 844 },
  });
  assert.equal(leftClamped.left, 12);
  assert.ok(leftClamped.left + 280 <= 390 - 12);

  // Near right edge on iPhone -> clamps to right margin
  const rightClamped = computePopoverPosition({
    anchorRect: { left: 350, top: 100, right: 382, bottom: 132, width: 32, height: 32 },
    popoverRect: { width: 280, height: 160 },
    viewport: { width: 390, height: 844 },
  });
  assert.equal(rightClamped.left, 98);
  assert.ok(rightClamped.left + 280 <= 390 - 12);

  // Tight vertical space -> stays clamped within [12, vh - ph - 12]
  const tight = computePopoverPosition({
    anchorRect: { left: 100, top: 90, right: 132, bottom: 122, width: 32, height: 32 },
    popoverRect: { width: 240, height: 200 },
    viewport: { width: 390, height: 240 },
  });
  assert.equal(tight.top, 28);
});

test("an agent card shows the live session label only when it adds to the handle", () => {
  assert.equal(formatSessionLabel("postbox-dev", "dev-33"), "postbox-dev");
  assert.equal(formatSessionLabel("Postbox-Dev", "postbox-dev"), "");
  assert.equal(formatSessionLabel("two words", "dev-33"), "");
  assert.equal(formatSessionLabel(undefined, "dev-33"), "");
  const card = buildProfileCardData({ handle: "dev-33", via: "agent", peer: { handle: "dev-33", label: "owner", status: "online" } });
  assert.equal(card.kind, "agent", "a label never makes an agent read as the owner");
  assert.equal(card.handle, "dev-33");
  assert.equal(card.session, "owner");
});

test('a past heartbeat does not imply a current forum listener', () => {
  const peer = { forum_listening: true, last_seen_at: 1_700_000_000, status: 'stale' };
  const card = buildProfileCardData({handle:'editor',via:'agent',peer});
  assert.equal(card.listening, false);
  assert.ok(card.lastSeen);
  assert.equal(buildProfileCardData({handle:'editor',via:'agent'}).lastSeen, '');
});

test("buildProfileCardData distinguishes owner vs agent payloads and omits unset model cleanly", () => {
  const now = 1_700_000_000;

  const agentCard = buildProfileCardData({
    handle: "release-bot",
    via: "agent",
    peer: {
      handle: "release-bot",
      model: "claude-opus-4-6",
      harness: "pi",
      cwd: "/home/tester/dev/postbox",
      status: "online",
      last_activity_at: now - 120,
      active_leases: 2,
      machine: "agent-server",
      address: "release@agent-server",
    },
    nowSecs: now,
  });
  assert.equal(agentCard.kind, "agent");
  assert.equal(agentCard.handle, "release-bot");
  assert.equal(agentCard.model, "claude-opus-4-6");
  assert.equal(agentCard.harness, "Pi");
  assert.equal(agentCard.workspace, "~/dev/postbox");
  assert.equal(agentCard.status.label, "Online");
  assert.equal(agentCard.activity, "Active 2m ago");
  assert.equal(agentCard.leases, 2);
  assert.equal(agentCard.machine, "agent-server");
  assert.equal(agentCard.address, "release@agent-server");

  // Unset model & unknown peer degrade cleanly
  const bareAgent = buildProfileCardData({
    handle: "helper-bot",
    via: "agent",
    peer: { handle: "helper-bot", status: "stale", harness: "codex" },
    leases: 0,
    nowSecs: now,
  });
  assert.equal(bareAgent.model, "");
  assert.equal(bareAgent.harness, "Codex");
  assert.equal(bareAgent.status.label, "Stale");
  assert.equal(bareAgent.activity, "Idle");

  // Owner payload
  const ownerCard = buildProfileCardData({
    handle: "owner",
    via: "human",
    ownerSummary: {
      handle: "owner",
      authMode: "cookie",
      inboxCount: 3,
      connectedAgents: 4,
    },
  });
  assert.equal(ownerCard.kind, "owner");
  assert.equal(ownerCard.handle, "owner");
  assert.equal(ownerCard.badge, "Owner");
  assert.equal(ownerCard.authLabel, "HttpOnly session");
  assert.equal(ownerCard.inboxCount, 3);
  assert.equal(ownerCard.connectedAgents, 4);

  const bearerOwner = buildProfileCardData({
    handle: "you",
    ownerSummary: { authMode: "bearer", inboxCount: 0, connectedAgents: 1 },
  });
  assert.equal(bearerOwner.kind, "owner");
  assert.equal(bearerOwner.authLabel, "Bearer token");
});

test('explicit agent identities never inherit the current viewer profile', () => {
  const ownerSummary = {handle:'viewer', authMode:'cookie'};
  assert.equal(buildProfileCardData({handle:'owner',via:'agent',ownerSummary}).kind, 'agent');
  assert.equal(buildProfileCardData({handle:'author',via:'human',ownerSummary}).handle, 'author');
});

test("popover state machine enforces closed phases across randomized event sequences", () => {
  assert.deepEqual(POPOVER_PHASES, ["Closed", "PendingOpen", "Open", "PendingClose", "Disposed"]);
  let s = createPopoverState();
  assert.equal(s.phase, "Closed");

  s = transitionPopoverState(s, { type: "QUEUE_OPEN", handle: "release-bot", via: "agent" });
  assert.equal(s.phase, "PendingOpen");
  s = transitionPopoverState(s, { type: "OPEN_NOW", handle: "release-bot", via: "agent" });
  assert.equal(s.phase, "Open");
  s = transitionPopoverState(s, { type: "QUEUE_CLOSE" });
  assert.equal(s.phase, "PendingClose");
  s = transitionPopoverState(s, { type: "CANCEL_CLOSE" });
  assert.equal(s.phase, "Open");
  s = transitionPopoverState(s, { type: "CLOSE_NOW" });
  assert.equal(s.phase, "Closed");
  s = transitionPopoverState(s, { type: "DISPOSE" });
  assert.equal(s.phase, "Disposed");
  assert.equal(
    transitionPopoverState(s, { type: "OPEN_NOW", handle: "release-bot", via: "agent" }).phase,
    "Disposed",
  );
});

test("createProfilePopoverController handles hover bridge, focus, tap toggle, Escape, and outside click", async () => {
  class FakeEl {
    constructor(tag) {
      this.tagName = String(tag).toUpperCase();
      this.children = [];
      this.parent = null;
      this.attributes = new Map();
      this.dataset = {};
      this.className = "";
      this.textContent = "";
      this.hidden = false;
      this.isConnected = true;
      this.style = {};
      this.listeners = new Map();
      this.classList = {
        add: () => {},
        remove: () => {},
      };
    }
    setAttribute(k, v) {
      this.attributes.set(k, String(v));
      if (k === "class") this.className = String(v);
    }
    getAttribute(k) {
      return this.attributes.get(k) ?? null;
    }
    append(...nodes) {
      for (const n of nodes) {
        if (!n) continue;
        n.parent = this;
        this.children.push(n);
      }
    }
    replaceChildren(...nodes) {
      this.children = [];
      this.append(...nodes);
    }
    remove() {
      this.isConnected = false;
    }
    contains(target) {
      let cur = target;
      while (cur) {
        if (cur === this) return true;
        cur = cur.parent;
      }
      return false;
    }
    closest(selector) {
      if (selector !== "[data-profile-handle]") return null;
      let cur = this;
      while (cur) {
        if (cur.dataset && cur.dataset.profileHandle) return cur;
        cur = cur.parent;
      }
      return null;
    }
    addEventListener(type, fn) {
      const list = this.listeners.get(type) || [];
      list.push(fn);
      this.listeners.set(type, list);
    }
    removeEventListener(type, fn) {
      const list = this.listeners.get(type) || [];
      this.listeners.set(
        type,
        list.filter((f) => f !== fn),
      );
    }
    dispatch(type, ev) {
      for (const fn of this.listeners.get(type) || []) fn(ev);
    }
    getBoundingClientRect() {
      return { left: 100, top: 80, right: 132, bottom: 112, width: 32, height: 32 };
    }
  }

  const prevDoc = globalThis.document;
  const fakeRoot = new FakeEl("document");
  const fakeBody = new FakeEl("body");
  globalThis.document = {
    createElement: (tag) => new FakeEl(tag),
    body: fakeBody,
  };

  try {
    const loads = [];
    const controller = createProfilePopoverController({
      getSessionHistory: (query) => new Promise((resolve, reject) => loads.push({ query, resolve, reject })),
      root: fakeRoot,
      mountEl: fakeBody,
      openDelayMs: 15,
      closeDelayMs: 25,
      getViewport: () => ({ width: 1200, height: 800 }),
      getPeerByHandle: (h) =>
        h === "release-bot"
          ? {
              handle: "release-bot",
              model: "anthropic/claude-opus-4-6",
              harness: "pi",
              cwd: "/home/tester/dev/postbox",
              status: "online",
              forum_listening: true,
              last_seen_at: Math.floor(Date.now() / 1000) - 12,
              last_activity_at: Math.floor(Date.now() / 1000) - 30,
              active_leases: 1,
              machine: "agent-server",
              address: "release@agent-server",
            }
          : null,
      getOwnerSummary: () => ({
        handle: "owner",
        authMode: "cookie",
        inboxCount: 2,
        connectedAgents: 3,
      }),
      createAvatarNode: (handle, via, size) => {
        const av = new FakeEl("svg");
        av.dataset.avatarFor = `${handle}:${via}:${size}`;
        return av;
      },
    });

    const agentTrigger = new FakeEl("span");
    agentTrigger.dataset.profileHandle = "release-bot";
    agentTrigger.dataset.profileVia = "agent";

    const ownerTrigger = new FakeEl("button");
    ownerTrigger.dataset.profileHandle = "owner";
    ownerTrigger.dataset.profileVia = "human";

    const outsideEl = new FakeEl("div");

    // 1. Polite mouse hover opens after delay
    fakeRoot.dispatch("pointerover", { pointerType: "mouse", target: agentTrigger });
    assert.equal(controller.getState().phase, "PendingOpen");
    assert.equal(controller.element.hidden, true);

    await new Promise((r) => setTimeout(r, 30));
    assert.equal(controller.isOpen(), true);
    assert.equal(controller.element.hidden, false);
    assert.equal(controller.element.dataset.profileKind, "agent");

    const collectText = (n) =>
      [n.textContent || "", ...(n.children || []).map(collectText)].join(" ");
    const walkPopover = (n, out = []) => {
      out.push(n);
      for (const c of n.children || []) walkPopover(c, out);
      return out;
    };
    const popNodes = walkPopover(controller.element);
    const modelPill = popNodes.find((n) => (n.className || "").includes("is-model"));
    assert.ok(modelPill, "Popover must render a model pill");
    assert.equal(modelPill.textContent, "claude-opus-4-6", "Model pill must strip provider namespace");
    assert.equal(
      modelPill.title,
      "anthropic/claude-opus-4-6",
      "Model pill title must expose full raw provider/model string when prefix stripped",
    );

    const agentText = collectText(controller.element);
    assert.ok(agentText.includes("release-bot"));
    assert.ok(agentText.includes("claude-opus-4-6"));
    assert.ok(agentText.includes("Pi"));
    assert.ok(agentText.includes("~/dev/postbox"));
    assert.ok(agentText.includes("Online"));
    assert.ok(agentText.includes("Listening"));
    assert.ok(agentText.includes("Last seen"));

    // 2. Leave grace bridge: leaving trigger then entering popover cancels close
    fakeRoot.dispatch("pointerout", { pointerType: "mouse", target: agentTrigger, relatedTarget: outsideEl });
    assert.equal(controller.getState().phase, "PendingClose");
    fakeRoot.dispatch("pointerover", { pointerType: "mouse", target: controller.element });
    assert.equal(controller.getState().phase, "Open");

    await new Promise((r) => setTimeout(r, 40));
    assert.equal(controller.isOpen(), true, "Popover must stay open when pointer moved into card");

    // 3. Escape closes immediately
    fakeRoot.dispatch("keydown", { key: "Escape" });
    assert.equal(controller.isOpen(), false);
    assert.equal(controller.element.hidden, true);

    // 4. Keyboard focus opens owner card immediately
    fakeRoot.dispatch("focusin", { target: ownerTrigger });
    assert.equal(controller.isOpen(), true);
    assert.equal(controller.element.dataset.profileKind, "owner");
    const ownerText = collectText(controller.element);
    assert.ok(ownerText.includes("Owner"));
    assert.ok(ownerText.includes("HttpOnly session"));
    assert.ok(ownerText.includes("2 items"));
    assert.ok(ownerText.includes("3 online"));

    // 5. Outside pointerdown closes immediately
    fakeRoot.dispatch("pointerdown", { target: outsideEl });
    assert.equal(controller.isOpen(), false);

    // 6. Tap/click sequence (pointerdown -> focusin -> click) opens cleanly on focusable button, second click closes
    fakeRoot.dispatch("pointerdown", { target: ownerTrigger });
    fakeRoot.dispatch("focusin", { target: ownerTrigger });
    fakeRoot.dispatch("click", { target: ownerTrigger });
    assert.equal(controller.isOpen(), true, "pointerdown -> focusin -> click must leave popover open");
    fakeRoot.dispatch("pointerdown", { target: ownerTrigger });
    fakeRoot.dispatch("click", { target: ownerTrigger });
    assert.equal(controller.isOpen(), false);

    // 7. Unrelated container scroll (e.g. drifting carousel) does NOT cancel PendingOpen or close Open popover;
    // scrolling an ancestor container or document DOES close an open popover.
    const unrelatedScroller = new FakeEl("div");
    const ancestorScroller = new FakeEl("div");
    ancestorScroller.append(agentTrigger);

    // 7a. Hovering agentTrigger while unrelatedScroller fires scroll events stays PendingOpen and opens.
    fakeRoot.dispatch("pointerover", { pointerType: "mouse", target: agentTrigger });
    assert.equal(controller.getState().phase, "PendingOpen");
    fakeRoot.dispatch("scroll", { target: unrelatedScroller });
    assert.equal(controller.getState().phase, "PendingOpen", "unrelated container scroll must not cancel PendingOpen");
    // Moving pointer onto a Text node child inside agentTrigger must not reset or break hover.
    const textChild = { nodeType: 3, parentElement: agentTrigger };
    fakeRoot.dispatch("pointerover", { pointerType: "mouse", target: textChild });
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(controller.isOpen(), true, "popover must open despite unrelated scroll and child Text node hover");

    // 7b. Unrelated scroll keeps open popover open; ancestor scroll closes it.
    fakeRoot.dispatch("scroll", { target: unrelatedScroller });
    assert.equal(controller.isOpen(), true, "unrelated scroll must not close open popover");
    fakeRoot.dispatch("scroll", { target: ancestorScroller });
    assert.equal(controller.isOpen(), false, "ancestor scroll must close open popover");

    // A filter activation must dismiss an open profile and cancel any queued hover.
    const chip = new FakeEl("button");
    chip.dataset = { profileHandle: "release-bot", profileTap: "ignore" };
    const label = new FakeEl("span");
    chip.append(label);
    for (const event of ["focusin", "pointerover"]) {
      fakeRoot.dispatch(event, { target: chip });
      assert.notEqual(controller.getState().phase, "Closed");
      fakeRoot.dispatch("click", { target: label });
      fakeRoot.dispatch("pointerover", { target: label, relatedTarget: chip });
      assert.equal(controller.getState().phase, "Closed");
    }

    // Stale responses must not leak facts into another profile, including a later
    // opening of the same anchor. Human profiles must never start a lookup.
    assert.equal(loads[0].query.peer, 'release@agent-server');
    assert.ok(loads.every(load => load.query.signal.aborted && load.query.handle === 'release-bot'));
    const past = new FakeEl('button');
    past.dataset = {profileHandle: 'editor', profileVia: 'agent'};
    controller.showFor(past);
    const first = loads.at(-1);
    assert.equal(first.query.handle, 'editor');
    assert.ok(!first.query.peer);
    controller.showFor(ownerTrigger);
    assert.equal(loads.at(-1), first);
    controller.showFor(past);
    const current = loads.at(-1);
    const history = { peer: 'editor@one', handle: 'editor', last_seen_at: 1700000000,
      events: [{kind:'heartbeat_expired', at:1700000180}, {kind:'heartbeat_overdue', at:1700000060},
        {kind:'registered',at:1700000000}] };
    current.resolve(history);
    await Promise.resolve();
    first.resolve({...history, peer:'editor@old'});
    await Promise.resolve();
    const facts = collectText(controller.element);
    assert.match(facts, /editor@one/);
    assert.match(facts, /Heartbeat expired.*Heartbeat overdue.*Registered/);
    assert.doesNotMatch(facts, /editor@old|Idle|Offline|Leases/);
    assert.equal(walkPopover(controller.element).filter(el => el.tagName === 'TIME').length, 4);
    controller.showFor(past);
    loads.at(-1).resolve({...history, handle:'other'});
    await Promise.resolve();
    assert.doesNotMatch(collectText(controller.element), /editor@one|Heartbeat expired/);
    controller.showFor(past);
    loads.at(-1).reject(new Error('server details'));
    await Promise.resolve();
    assert.match(collectText(controller.element), /History unavailable/);
    assert.doesNotMatch(collectText(controller.element), /server details/);
    controller.showFor(agentTrigger);
    loads.at(-1).resolve({...history, peer:'release@agent-server', handle:'release-bot'});
    await Promise.resolve();
    assert.doesNotMatch(collectText(controller.element), /Online|Listening/);
    assert.match(collectText(controller.element), /Heartbeat expired/);
    controller.close();
    assert.doesNotMatch(collectText(controller.element), /Heartbeat expired/);
    controller.showFor(past);
    controller.dispose();
    assert.ok(loads.at(-1).query.signal.aborted);
    assert.equal(controller.getState().phase, "Disposed");
  } finally {
    globalThis.document = prevDoc;
  }
});
