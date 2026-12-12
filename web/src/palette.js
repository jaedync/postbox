// Accessible Cmd+K / Ctrl+K command palette for Postbox Web PWA.
// Fuzzy filters queues, open threads, and commands with zero innerHTML.

const DEFAULT_GROUP_ORDER = ["Mail", "Agents", "Queues", "Actions", "Threads", "Appearance"];

export function fuzzyScore(text, query) {
  const q = String(query || "").trim().toLowerCase();
  if (!q) return 1;
  const hay = String(text || "").toLowerCase();
  if (!hay) return 0;

  if (hay === q) return 1000;
  if (hay.startsWith(q)) return 600 - (hay.length - q.length);

  const subIdx = hay.indexOf(q);
  if (subIdx >= 0) {
    const boundaryBonus = subIdx === 0 || /[\s:_-]/.test(hay[subIdx - 1]) ? 120 : 0;
    return 350 + boundaryBonus - subIdx;
  }

  let score = 0;
  let qi = 0;
  let streak = 0;
  for (let hi = 0; hi < hay.length && qi < q.length; hi += 1) {
    if (hay[hi] === q[qi]) {
      streak += 1;
      const boundary = hi === 0 || /[\s:_-]/.test(hay[hi - 1]) ? 18 : 0;
      score += 10 + streak * 6 + boundary;
      qi += 1;
    } else {
      streak = 0;
    }
  }
  return qi === q.length ? score : 0;
}

export function filterPaletteEntries(commands, threads, query, { maxThreads = 10, maxCommands = 12 } = {}) {
  const q = String(query || "").trim();
  const cmdItems = (commands || []).map((cmd) => ({
    kind: "command",
    id: cmd.id,
    group: cmd.group || "Actions",
    title: cmd.title,
    subtitle: cmd.subtitle || "",
    shortcut: cmd.shortcut || "",
    searchText: [cmd.title, cmd.subtitle, cmd.keywords].filter(Boolean).join(" "),
    run: cmd.run,
  }));

  const threadItems = (threads || [])
    .filter((t) => t && !t.trashed_at)
    .map((thread) => ({
      kind: "thread",
      id: `thread-${thread.id}`,
      group: "Threads",
      title: thread.title || "Untitled",
      subtitle: thread.summary || "",
      shortcut: "",
      searchText: [thread.title, thread.summary].filter(Boolean).join(" "),
      thread,
    }));

  if (!q) {
    const groups = [];
    for (const groupName of DEFAULT_GROUP_ORDER) {
      const items =
        groupName === "Threads"
          ? threadItems.slice(0, 6)
          : cmdItems.filter((c) => c.group === groupName);
      if (items.length > 0) {
        groups.push({ group: groupName, items });
      }
    }
    return groups;
  }

  // Metadata can make an exact title (Snooze) rank below a prefix (Snoozed).
  const exact = q.toLowerCase();
  const rank = (list, limit) =>
    list
      .map(item => ({
        item,
        score: String(item.title).toLowerCase() === exact ? Number.MAX_SAFE_INTEGER : fuzzyScore(item.searchText, q),
      }))
      .filter((r) => r.score > 0)
      .sort((a, b) => b.score - a.score)
      .slice(0, limit);

  const rankedCmds = rank(cmdItems, maxCommands);
  const rankedThreads = rank(threadItems, maxThreads);

  const buckets = [
    { group: "Commands", ranked: rankedCmds },
    { group: "Threads", ranked: rankedThreads },
  ].filter((b) => b.ranked.length > 0);

  buckets.sort((a, b) => (b.ranked[0]?.score || 0) - (a.ranked[0]?.score || 0));

  return buckets.map((b) => ({
    group: b.group,
    items: b.ranked.map((r) => r.item),
  }));
}

function makeEl(tag, cls, text) {
  const node = document.createElement(tag);
  if (cls) node.className = cls;
  if (text != null) node.textContent = text;
  return node;
}

function sameEntry(a, b) {
  return a.kind === b?.kind && a.id === b.id;
}

export function createPaletteController({
  backdropEl, inputEl, listEl, closeEl, getContext, onSelectThread, onClose, focusFallback,
}) {
  let modal = { tag: "Closed" };
  let flatEntries = [];
  let options = [];
  let activeIndex = -1;
  const isOpen = () => modal.tag === "Open";

  function setActive(index, scroll = true) {
    activeIndex = options[index] ? index : -1;
    options.forEach((node, idx) => {
      node.setAttribute("aria-selected", idx === activeIndex ? "true" : "false");
    });
    const activeNode = options[activeIndex];
    if (!activeNode) {
      inputEl.removeAttribute("aria-activedescendant");
      return;
    }
    inputEl.setAttribute("aria-activedescendant", activeNode.id);
    if (scroll) {
      if (activeIndex === 0) listEl.scrollTop = 0;
      else activeNode.scrollIntoView?.({ block: "nearest", inline: "nearest" });
    }
  }

  function executeEntry(entry) {
    if (!isOpen() || !entry) return;
    close();
    if (entry.kind === "thread") {
      onSelectThread?.(entry.thread);
    } else if (typeof entry.run === "function") {
      entry.run();
    }
  }

  function renderList({ refresh = false } = {}) {
    const ctx = getContext();
    const groups = filterPaletteEntries(ctx.commands, ctx.threads, inputEl.value);
    const previous = flatEntries;
    const selected = previous[activeIndex];
    flatEntries = groups.flatMap(section => section.items);
    // Refresh callbacks and thread data without interrupting scrolling or a pending click.
    if (refresh && previous.length === flatEntries.length && flatEntries.every((entry, i) => {
      const old = previous[i];
      return sameEntry(entry, old) && entry.group === old.group && entry.title === old.title &&
        entry.subtitle === old.subtitle && entry.shortcut === old.shortcut;
    })) return;

    listEl.replaceChildren();
    options = [];

    for (const section of groups) {
      const groupWrap = makeEl("div", "palette-group");
      groupWrap.setAttribute("role", "group");
      const heading = makeEl("div", "palette-group-title", section.group);
      heading.id = `pal-group-${section.group.toLowerCase().replace(/\s+/g, "-")}`;
      groupWrap.setAttribute("aria-labelledby", heading.id);
      groupWrap.append(heading);

      for (const entry of section.items) {
        const idx = options.length;
        const opt = makeEl("button", "palette-option");
        options.push(opt);
        opt.type = "button";
        opt.tabIndex = -1;
        opt.id = `pal-opt-${idx}`;
        opt.setAttribute("role", "option");

        const body = makeEl("span", "palette-option-body");
        body.append(makeEl("span", "palette-option-title", entry.title));
        if (entry.subtitle) {
          body.append(makeEl("span", "palette-option-sub", entry.subtitle));
        }
        opt.append(body);

        if (entry.shortcut) {
          opt.append(makeEl("kbd", "kbd-chip", entry.shortcut));
        }

        opt.addEventListener("pointermove", event => {
          if (!isOpen() || event.pointerType === "touch" || options[idx] !== opt) return;
          // Scrolling a new result under a stationary pointer is not a selection.
          if (modal.x === event.clientX && modal.y === event.clientY) return;
          modal.x = event.clientX;
          modal.y = event.clientY;
          if (activeIndex !== idx) setActive(idx, false);
        });
        opt.addEventListener("click", () => {
          if (options[idx] === opt) executeEntry(flatEntries[idx]);
        });
        groupWrap.append(opt);
      }

      listEl.append(groupWrap);
    }

    if (flatEntries.length === 0) {
      listEl.append(makeEl("div", "palette-empty", `No matches for "${inputEl.value.trim()}".`));
    }
    // A vanished result must not silently arm a different command for Enter.
    if (refresh) setActive(flatEntries.findIndex(item => sameEntry(item, selected)));
    else {
      listEl.scrollTop = 0;
      setActive(0, false);
    }
  }

  function onKeyDown(e) {
    if (e.isComposing || e.keyCode === 229) {
      e.stopPropagation();
      return;
    }
    if (e.key === "Escape" || e.key === "BrowserBack") {
      e.preventDefault();
      e.stopPropagation();
      close();
    } else if (e.key === "Tab") {
      e.preventDefault();
      // Two stops in either direction. The combobox owns focus for every option.
      (e.target === inputEl ? closeEl : inputEl).focus();
    } else if (e.key === "ArrowDown" || e.key === "ArrowUp") {
      e.preventDefault();
      if (e.target !== inputEl) inputEl.focus();
      const count = flatEntries.length;
      if (!count) return;
      if (e.key === "ArrowDown") setActive((activeIndex + 1) % count);
      else setActive((activeIndex > 0 ? activeIndex : count) - 1);
    } else if (e.key === "Enter" && e.target === inputEl) {
      e.preventDefault();
      if (!e.repeat) executeEntry(flatEntries[activeIndex]);
    }
  }

  function transition(tag) {
    if (modal.tag === tag) return;
    if (tag === "Open") {
      const siblings = [...backdropEl.parentElement.children].filter(node => node !== backdropEl && !node.inert);
      const watcher = window.CloseWatcher ? new window.CloseWatcher() : null;
      modal = { tag, siblings, watcher, returnTo: document.activeElement };
      watcher?.addEventListener("close", close);
      for (const node of siblings) node.inert = true;
      window.addEventListener("keydown", onKeyDown, true);
      backdropEl.hidden = false;
      inputEl.value = "";
      renderList();
      inputEl.focus();
      return;
    }
    const { siblings, watcher, returnTo } = modal;
    modal = { tag: "Closed" };
    watcher?.destroy();
    window.removeEventListener("keydown", onKeyDown, true);
    backdropEl.hidden = true;
    for (const node of siblings) node.inert = false;
    onClose?.();
    if (returnTo?.isConnected && returnTo !== document.body) returnTo.focus({ preventScroll: true });
    if (returnTo === document.body || document.activeElement !== returnTo) focusFallback?.();
  }

  const close = () => transition("Closed");
  inputEl.addEventListener("input", () => renderList());
  backdropEl.addEventListener("mousedown", e => {
    if (e.target !== inputEl && !closeEl.contains(e.target)) e.preventDefault();
  });
  backdropEl.addEventListener("click", (e) => {
    if (e.target === backdropEl) close();
  });

  return {
    open: () => transition("Open"),
    close,
    refresh: () => {
      if (isOpen()) renderList({ refresh: true });
    },
    isOpen,
  };
}
