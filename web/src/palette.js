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

  const rank = (list, limit) =>
    list
      .map((item) => ({ item, score: fuzzyScore(item.searchText, q) }))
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

export function createPaletteController({ backdropEl, inputEl, listEl, getContext, onSelectThread, onClose }) {
  let flatEntries = [];
  let activeIndex = 0;
  let previouslyFocused = null;
  let open = false;

  function setActive(index, scroll = true) {
    if (flatEntries.length === 0) {
      activeIndex = 0;
      inputEl.removeAttribute("aria-activedescendant");
      return;
    }
    activeIndex = Math.max(0, Math.min(index, flatEntries.length - 1));
    const options = listEl.querySelectorAll(".palette-option");
    options.forEach((node, idx) => {
      node.setAttribute("aria-selected", idx === activeIndex ? "true" : "false");
    });
    const activeNode = options[activeIndex];
    if (activeNode) {
      inputEl.setAttribute("aria-activedescendant", activeNode.id);
      if (scroll && typeof activeNode.scrollIntoView === "function") {
        activeNode.scrollIntoView({ block: "nearest" });
      }
    }
  }

  function executeEntry(entry) {
    if (!entry) return;
    close();
    if (entry.kind === "thread") {
      onSelectThread?.(entry.thread);
    } else if (typeof entry.run === "function") {
      entry.run();
    }
  }

  function renderList() {
    const ctx = getContext();
    const groups = filterPaletteEntries(ctx.commands, ctx.threads, inputEl.value);
    listEl.replaceChildren();
    flatEntries = [];

    for (const section of groups) {
      const groupWrap = makeEl("div", "palette-group");
      groupWrap.setAttribute("role", "group");
      const heading = makeEl("div", "palette-group-title", section.group);
      heading.id = `pal-group-${section.group.toLowerCase().replace(/\s+/g, "-")}`;
      groupWrap.setAttribute("aria-labelledby", heading.id);
      groupWrap.append(heading);

      for (const entry of section.items) {
        const idx = flatEntries.length;
        flatEntries.push(entry);

        const opt = makeEl("button", "palette-option");
        opt.type = "button";
        opt.id = `pal-opt-${idx}`;
        opt.setAttribute("role", "option");
        opt.setAttribute("aria-selected", idx === 0 ? "true" : "false");

        const body = makeEl("span", "palette-option-body");
        body.append(makeEl("span", "palette-option-title", entry.title));
        if (entry.subtitle) {
          body.append(makeEl("span", "palette-option-sub", entry.subtitle));
        }
        opt.append(body);

        if (entry.shortcut) {
          opt.append(makeEl("kbd", "kbd-chip", entry.shortcut));
        }

        opt.addEventListener("pointermove", () => {
          if (activeIndex !== idx) setActive(idx, false);
        });
        opt.addEventListener("click", () => executeEntry(entry));
        groupWrap.append(opt);
      }

      listEl.append(groupWrap);
    }

    if (flatEntries.length === 0) {
      listEl.append(makeEl("div", "palette-empty", `No matches for "${inputEl.value.trim()}".`));
    }
    setActive(0, false);
  }

  function openPalette() {
    if (open) {
      inputEl.select();
      return;
    }
    open = true;
    previouslyFocused = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    backdropEl.hidden = false;
    inputEl.value = "";
    renderList();
    inputEl.focus();
  }

  function close() {
    if (!open) return;
    open = false;
    backdropEl.hidden = true;
    const toRestore = previouslyFocused;
    previouslyFocused = null;
    onClose?.();
    if (toRestore && toRestore.isConnected) {
      toRestore.focus();
    }
  }

  inputEl.addEventListener("input", () => renderList());
  inputEl.addEventListener("keydown", (e) => {
    if (e.key === "ArrowDown") {
      e.preventDefault();
      if (flatEntries.length > 0) setActive((activeIndex + 1) % flatEntries.length, true);
    } else if (e.key === "ArrowUp") {
      e.preventDefault();
      if (flatEntries.length > 0) setActive((activeIndex - 1 + flatEntries.length) % flatEntries.length, true);
    } else if (e.key === "Enter") {
      e.preventDefault();
      executeEntry(flatEntries[activeIndex]);
    } else if (e.key === "Escape") {
      e.preventDefault();
      e.stopPropagation();
      close();
    }
  });

  backdropEl.addEventListener("click", (e) => {
    if (e.target === backdropEl) close();
  });

  return {
    open: openPalette,
    close,
    refresh: () => {
      if (open) renderList();
    },
    isOpen: () => open,
  };
}
