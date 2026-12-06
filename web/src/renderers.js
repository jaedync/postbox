// XSS-safe artifact renderers for Postbox Web PWA.
// Never uses innerHTML on untrusted input; all DOM is built with createElement and textContent.

const SAFE_URL_RE = /^(https?:\/\/|\/(?!\/))/i;

export function safeHref(raw) {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  return SAFE_URL_RE.test(trimmed) ? trimmed : null;
}

export function parseMarkdownBlocks(source) {
  const lines = String(source || "").replace(/\r\n/g, "\n").split("\n");
  const blocks = [];
  let i = 0;

  while (i < lines.length) {
    const line = lines[i];
    if (!line.trim()) {
      i += 1;
      continue;
    }

    // Fenced code block
    const fence = line.match(/^```([a-zA-Z0-9_-]*)\s*$/);
    if (fence) {
      const lang = fence[1] || "";
      const codeLines = [];
      i += 1;
      while (i < lines.length && !/^```\s*$/.test(lines[i])) {
        codeLines.push(lines[i]);
        i += 1;
      }
      if (i < lines.length) i += 1;
      blocks.push({ id: `blk-${blocks.length}`, type: "code", lang, text: codeLines.join("\n") });
      continue;
    }

    // Heading
    const heading = line.match(/^(#{1,4})\s+(.+)$/);
    if (heading) {
      blocks.push({ id: `blk-${blocks.length}`, type: "heading", level: heading[1].length, text: heading[2].trim() });
      i += 1;
      continue;
    }

    // Markdown table
    if (
      line.includes("|") &&
      i + 1 < lines.length &&
      /^\s*\|?(\s*:?-+:?\s*\|)+\s*:?-+:?\s*\|?\s*$/.test(lines[i + 1])
    ) {
      const splitRow = (row) =>
        row
          .trim()
          .replace(/^\|/, "")
          .replace(/\|$/, "")
          .split("|")
          .map((c) => c.trim());
      const headers = splitRow(line);
      i += 2;
      const rows = [];
      while (i < lines.length && lines[i].includes("|") && lines[i].trim()) {
        rows.push(splitRow(lines[i]));
        i += 1;
      }
      blocks.push({ id: `blk-${blocks.length}`, type: "table", headers, rows });
      continue;
    }

    // Unordered list
    if (/^\s*[-*]\s+/.test(line)) {
      const items = [];
      while (i < lines.length && /^\s*[-*]\s+/.test(lines[i])) {
        items.push(lines[i].replace(/^\s*[-*]\s+/, "").trim());
        i += 1;
      }
      blocks.push({ id: `blk-${blocks.length}`, type: "list", items });
      continue;
    }

    // Paragraph
    const para = [];
    while (
      i < lines.length &&
      lines[i].trim() &&
      !/^```/.test(lines[i]) &&
      !/^#{1,4}\s+/.test(lines[i]) &&
      !/^\s*[-*]\s+/.test(lines[i])
    ) {
      para.push(lines[i].trim());
      i += 1;
    }
    blocks.push({ id: `blk-${blocks.length}`, type: "paragraph", text: para.join(" ") });
  }

  return blocks;
}

export function parseInlineTokens(text) {
  const input = String(text || "");
  const tokens = [];
  const pattern = /(`[^`]+`|\*\*[^*]+\*\*|\[[^\]]+\]\([^)]+\))/g;
  let last = 0;

  for (const match of input.matchAll(pattern)) {
    const start = match.index ?? 0;
    if (start > last) {
      tokens.push({ type: "text", text: input.slice(last, start) });
    }
    const raw = match[0];
    if (raw.startsWith("`")) {
      tokens.push({ type: "code", text: raw.slice(1, -1) });
    } else if (raw.startsWith("**")) {
      tokens.push({ type: "strong", text: raw.slice(2, -2) });
    } else {
      const linkMatch = raw.match(/^\[([^\]]+)\]\(([^)]+)\)$/);
      if (linkMatch) {
        const href = safeHref(linkMatch[2]);
        if (href) {
          tokens.push({ type: "link", text: linkMatch[1], href });
        } else {
          tokens.push({ type: "text", text: linkMatch[1] });
        }
      }
    }
    last = start + raw.length;
  }

  if (last < input.length) {
    tokens.push({ type: "text", text: input.slice(last) });
  }
  return tokens;
}

export function formatConfirmStatement(raw) {
  const cleaned = String(raw || "")
    .replace(/\s+as human principal\s*\(via:\s*human\)\s*$/i, "")
    .replace(/\s*\(via:\s*human\)\s*$/i, "")
    .trim();
  if (!cleaned || /^approve$/i.test(cleaned)) {
    return "Confirm approval";
  }
  return cleaned;
}

export function formatMessageBody(raw) {
  const text = String(raw ?? "");
  if (/^Submitted form answers \(rev \d+\) via:\s*human\.?$/i.test(text.trim())) {
    return "Submitted response.";
  }
  return text;
}

export function validateFormSubmission(schema, values) {
  const errors = [];
  const fields = Array.isArray(schema?.fields) ? schema.fields : [];
  for (const field of fields) {
    const kind = field.kind ?? field.type;
    const val = values[field.id];
    if (!field.required) continue;
    const label = field.label || field.id;
    if (kind === "confirm" && val !== true) {
      errors.push({ field: field.id, label, message: "Confirmation required." });
    } else if (kind === "multi" && (!Array.isArray(val) || val.length === 0)) {
      errors.push({ field: field.id, label, message: "Select at least one option." });
    } else if (kind !== "confirm" && kind !== "multi" && (val === undefined || val === null || String(val).trim() === "")) {
      errors.push({ field: field.id, label, message: "Value required." });
    }
  }
  if (errors.length > 0) {
    return { ok: false, errors };
  }
  const confirmField = fields.find((f) => (f.kind ?? f.type) === "confirm");
  const payload = {
    server_rev: schema.server_rev ?? 1,
    answers: { ...values },
    human_confirmed: confirmField ? Boolean(values[confirmField.id]) : true,
  };
  const artifactRev = schema?.artifact_rev ?? schema?.rev;
  if (artifactRev != null) {
    payload.artifact_rev = artifactRev;
  }
  return {
    ok: true,
    errors: [],
    payload,
  };
}

export function applyDiffDecision(decisions, hunkId, decision) {
  const allowed = decision === "accepted" || decision === "rejected" ? decision : "pending";
  return { ...decisions, [hunkId]: allowed };
}

export function paginateGallery(items, page, perPage = 3) {
  const safePerPage = Math.max(1, perPage);
  const totalPages = Math.max(1, Math.ceil(items.length / safePerPage));
  const clamped = Math.max(0, Math.min(page, totalPages - 1));
  const start = clamped * safePerPage;
  return {
    page: clamped,
    totalPages,
    slice: items.slice(start, start + safePerPage),
  };
}

function appendInline(parent, text) {
  for (const tok of parseInlineTokens(text)) {
    if (tok.type === "text") {
      parent.append(document.createTextNode(tok.text));
    } else if (tok.type === "code") {
      const code = document.createElement("code");
      code.textContent = tok.text;
      parent.append(code);
    } else if (tok.type === "strong") {
      const strong = document.createElement("strong");
      strong.textContent = tok.text;
      parent.append(strong);
    } else if (tok.type === "link") {
      const a = document.createElement("a");
      a.href = tok.href;
      a.textContent = tok.text;
      a.target = "_blank";
      a.rel = "noopener noreferrer";
      parent.append(a);
    }
  }
}

function makeEl(tag, cls, text) {
  const node = document.createElement(tag);
  if (cls) node.className = cls;
  if (text != null) node.textContent = text;
  return node;
}

// 1. Markdown report with anchored inline comments
export function renderMarkdownArtifact(artifact, { onAddComment }) {
  const root = makeEl("section", "artifact artifact-markdown");
  const blocks = parseMarkdownBlocks(artifact.markdown || "");
  const commentsByAnchor = new Map();
  for (const c of artifact.comments || []) {
    const anchorKey = c.anchor ?? c.anchor_target ?? "blk-0";
    const list = commentsByAnchor.get(anchorKey) || [];
    list.push(c);
    commentsByAnchor.set(anchorKey, list);
  }

  for (const blk of blocks) {
    const wrap = makeEl("div", "md-block");
    wrap.dataset.anchor = blk.id;

    let contentNode;
    if (blk.type === "heading") {
      const level = Math.min(4, Math.max(2, blk.level + 1));
      contentNode = document.createElement(`h${level}`);
      contentNode.className = "md-heading";
      appendInline(contentNode, blk.text);
    } else if (blk.type === "paragraph") {
      contentNode = makeEl("p", "md-p");
      appendInline(contentNode, blk.text);
    } else if (blk.type === "list") {
      contentNode = makeEl("ul", "md-list");
      for (const item of blk.items) {
        const li = document.createElement("li");
        appendInline(li, item);
        contentNode.append(li);
      }
    } else if (blk.type === "code") {
      contentNode = makeEl("pre", "md-pre");
      const code = makeEl("code", null, blk.text);
      contentNode.append(code);
    } else if (blk.type === "table") {
      const tableWrap = makeEl("div", "table-scroll");
      const table = makeEl("table", "data-table");
      const thead = document.createElement("thead");
      const htr = document.createElement("tr");
      for (const h of blk.headers) htr.append(makeEl("th", null, h));
      thead.append(htr);
      const tbody = document.createElement("tbody");
      for (const row of blk.rows) {
        const tr = document.createElement("tr");
        for (const cell of row) tr.append(makeEl("td", null, cell));
        tbody.append(tr);
      }
      table.append(thead, tbody);
      tableWrap.append(table);
      contentNode = tableWrap;
    }

    const row = makeEl("div", "md-block-row");
    row.append(contentNode);

    const anchorComments = commentsByAnchor.get(blk.id) || [];
    const noteBtn = makeEl(
      "button",
      "btn btn-quiet md-comment-btn",
      anchorComments.length ? `Notes (${anchorComments.length})` : "Note",
    );
    noteBtn.type = "button";
    row.append(noteBtn);
    wrap.append(row);

    const drawer = makeEl("div", "md-comments");
    drawer.hidden = anchorComments.length === 0;
    for (const c of anchorComments) {
      const item = makeEl("div", "md-comment-item");
      item.append(makeEl("span", "md-comment-author", c.author || "you"), makeEl("p", null, c.body));
      drawer.append(item);
    }

    const form = makeEl("form", "md-comment-form");
    const input = makeEl("input", "text-input");
    input.type = "text";
    input.placeholder = "Add inline note";
    input.setAttribute("aria-label", "Inline note");
    const sendBtn = makeEl("button", "btn btn-secondary", "Post");
    sendBtn.type = "submit";
    form.append(input, sendBtn);
    form.addEventListener("submit", async (e) => {
      e.preventDefault();
      const body = input.value.trim();
      if (!body) return;
      const anchorKind = blk.type === "heading" ? "heading" : "selection";
      sendBtn.disabled = true;
      try {
        const ok = await onAddComment?.(blk.id, body, anchorKind);
        if (ok !== false) {
          input.value = "";
        }
      } finally {
        sendBtn.disabled = false;
      }
    });
    drawer.append(form);

    noteBtn.addEventListener("click", () => {
      drawer.hidden = !drawer.hidden;
      if (!drawer.hidden) input.focus();
    });

    wrap.append(drawer);
    root.append(wrap);
  }

  return root;
}

// 2. Interactive Form renderer with optimistic server_rev conflict handling
export function renderFormArtifact(artifact, { onSubmit, onReload }) {
  const root = makeEl("section", "artifact artifact-form");
  const values = { ...(artifact.answers || {}) };
  for (const f of artifact.fields || []) {
    const fKind = f.kind ?? f.type;
    if (values[f.id] === undefined) {
      if (fKind === "multi") values[f.id] = Array.isArray(f.default) ? [...f.default] : [];
      else if (fKind === "scale") values[f.id] = f.default ?? f.min ?? 1;
      else if (fKind === "confirm") values[f.id] = false;
      else values[f.id] = f.default ?? "";
    }
  }

  if (artifact.description) {
    root.append(makeEl("p", "form-description", artifact.description));
  }

  const conflictBox = makeEl("div", "banner banner-error");
  conflictBox.hidden = !artifact.conflict;
  if (artifact.conflict) {
    conflictBox.append(
      makeEl("span", null, "This form changed before you submitted. Review the updated version and submit again."),
    );
    const reloadBtn = makeEl("button", "btn btn-secondary", "Reload form");
    reloadBtn.type = "button";
    reloadBtn.addEventListener("click", () => onReload?.());
    conflictBox.append(reloadBtn);
  }
  root.append(conflictBox);

  const errorBox = makeEl("div", "banner banner-error");
  errorBox.hidden = true;
  root.append(errorBox);

  const submittedBox = makeEl("div", "banner banner-ok");
  submittedBox.hidden = !artifact.submittedAt;
  if (artifact.submittedAt) {
    submittedBox.textContent = "Response recorded.";
  }
  root.append(submittedBox);

  const form = makeEl("form", "postbox-form");

  for (const field of artifact.fields || []) {
    const fieldKind = field.kind ?? field.type;
    const group = makeEl("fieldset", "form-group");
    const legend = makeEl("legend", "form-label", field.label);
    group.append(legend);

    if (fieldKind === "choice") {
      const list = makeEl("div", "choice-list");
      const choiceLabels = [];
      for (const opt of field.options || []) {
        const isChecked = values[field.id] === opt;
        const label = makeEl("label", `choice-item ${isChecked ? "is-checked" : ""}`);
        const input = document.createElement("input");
        input.type = "radio";
        input.name = `field-${field.id}`;
        input.value = opt;
        input.checked = isChecked;
        input.addEventListener("change", () => {
          values[field.id] = opt;
          for (const item of choiceLabels) {
            item.label.classList.toggle("is-checked", item.opt === opt);
          }
        });
        label.append(input, makeEl("span", null, opt));
        choiceLabels.push({ label, opt });
        list.append(label);
      }
      group.append(list);
    } else if (fieldKind === "multi") {
      const list = makeEl("div", "choice-list");
      for (const opt of field.options || []) {
        const isChecked = Array.isArray(values[field.id]) && values[field.id].includes(opt);
        const label = makeEl("label", `choice-item ${isChecked ? "is-checked" : ""}`);
        const input = document.createElement("input");
        input.type = "checkbox";
        input.value = opt;
        input.checked = isChecked;
        input.addEventListener("change", () => {
          const set = new Set(values[field.id] || []);
          if (input.checked) set.add(opt);
          else set.delete(opt);
          values[field.id] = [...set];
          label.classList.toggle("is-checked", input.checked);
        });
        label.append(input, makeEl("span", null, opt));
        list.append(label);
      }
      group.append(list);
    } else if (fieldKind === "scale") {
      const row = makeEl("div", "scale-row");
      const min = field.min ?? 1;
      const max = field.max ?? 5;
      const range = document.createElement("input");
      range.type = "range";
      range.className = "scale-input";
      range.min = String(min);
      range.max = String(max);
      range.step = "1";
      range.value = String(values[field.id]);
      range.setAttribute("aria-label", field.label);
      const readout = makeEl("span", "meta-text scale-value", `${values[field.id]} / ${max}`);
      range.addEventListener("input", () => {
        values[field.id] = Number(range.value);
        readout.textContent = `${range.value} / ${max}`;
      });
      row.append(range, readout);
      group.append(row);
    } else if (fieldKind === "text") {
      const area = makeEl("textarea", "text-area");
      area.rows = 3;
      area.value = String(values[field.id] || "");
      area.placeholder = field.placeholder || "";
      area.setAttribute("aria-label", field.label);
      area.addEventListener("input", () => {
        values[field.id] = area.value;
      });
      group.append(area);
    } else if (fieldKind === "confirm") {
      const isChecked = Boolean(values[field.id]);
      const label = makeEl("label", `choice-item confirm-item ${isChecked ? "is-checked" : ""}`);
      const input = document.createElement("input");
      input.type = "checkbox";
      input.checked = isChecked;
      input.addEventListener("change", () => {
        values[field.id] = input.checked;
        label.classList.toggle("is-checked", input.checked);
      });
      label.append(input, makeEl("span", null, formatConfirmStatement(field.statement)));
      group.append(label);
    }

    form.append(group);
  }

  const actions = makeEl("div", "form-actions");
  const submitBtn = makeEl("button", "btn btn-primary", "Submit answer");
  submitBtn.type = "submit";
  actions.append(submitBtn);
  form.append(actions);

  form.addEventListener("submit", async (e) => {
    e.preventDefault();
    const check = validateFormSubmission(artifact, values);
    if (!check.ok) {
      errorBox.textContent = check.errors.map((err) => `${err.label || err.field}: ${err.message}`).join(" ");
      errorBox.hidden = false;
      return;
    }
    errorBox.hidden = true;
    submitBtn.disabled = true;
    try {
      await onSubmit?.(check.payload);
    } finally {
      submitBtn.disabled = false;
    }
  });

  root.append(form);
  return root;
}

// 3. Unified / Side-by-Side Diff viewer with per-hunk Accept / Reject
export function renderDiffArtifact(artifact, { onHunkDecision }) {
  const root = makeEl("section", "artifact artifact-diff");
  let mode = "unified";
  let decisions = { ...(artifact.decisions || {}) };

  const toolbar = makeEl("div", "diff-toolbar");
  const fileLabel = makeEl("span", "mono-meta", artifact.filePath || "patch.diff");
  const modeGroup = makeEl("div", "segmented");
  const unifiedBtn = makeEl("button", "btn btn-quiet is-active", "Unified");
  const splitBtn = makeEl("button", "btn btn-quiet", "Side-by-side");
  unifiedBtn.type = "button";
  splitBtn.type = "button";
  modeGroup.append(unifiedBtn, splitBtn);
  toolbar.append(fileLabel, modeGroup);
  root.append(toolbar);

  const hunksContainer = makeEl("div", "diff-hunks");
  root.append(hunksContainer);

  function drawHunks() {
    hunksContainer.replaceChildren();
    unifiedBtn.classList.toggle("is-active", mode === "unified");
    splitBtn.classList.toggle("is-active", mode === "split");

    for (const hunk of artifact.hunks || []) {
      const state = decisions[hunk.id] || "pending";
      const card = makeEl("article", `diff-hunk diff-${state}`);

      const head = makeEl("div", "diff-hunk-head");
      head.append(makeEl("span", "mono-meta", hunk.header));

      const controls = makeEl("div", "diff-hunk-actions");
      if (state === "accepted" || state === "rejected") {
        const label = state === "accepted" ? "Accepted" : "Rejected";
        controls.append(makeEl("span", `diff-status diff-status-${state}`, label));
      }
      const acceptBtn = makeEl("button", `btn btn-secondary ${state === "accepted" ? "is-active" : ""}`, "Accept");
      const rejectBtn = makeEl("button", `btn btn-quiet ${state === "rejected" ? "is-active" : ""}`, "Reject");
      acceptBtn.type = "button";
      rejectBtn.type = "button";
      const runDecision = async (nextDecision) => {
        acceptBtn.disabled = true;
        rejectBtn.disabled = true;
        try {
          const result = await onHunkDecision?.(hunk.id, nextDecision);
          if (result === false) return;
          const resolved = typeof result === "string" ? result : nextDecision;
          decisions = applyDiffDecision(decisions, hunk.id, resolved);
          drawHunks();
        } catch {
          // Error is reported by caller; keep server-confirmed state.
        } finally {
          acceptBtn.disabled = false;
          rejectBtn.disabled = false;
        }
      };
      acceptBtn.addEventListener("click", () => {
        void runDecision("accepted");
      });
      rejectBtn.addEventListener("click", () => {
        void runDecision("rejected");
      });
      controls.append(acceptBtn, rejectBtn);
      head.append(controls);
      card.append(head);

      if (mode === "unified") {
        const pre = makeEl("div", "diff-lines");
        for (const ln of hunk.lines || []) {
          const row = makeEl("div", `diff-line diff-line-${ln.kind}`);
          const prefix = ln.kind === "add" ? "+" : ln.kind === "del" ? "-" : " ";
          row.append(makeEl("span", "diff-gutter", prefix), makeEl("code", null, ln.text));
          pre.append(row);
        }
        card.append(pre);
      } else {
        const grid = makeEl("div", "diff-split");
        const left = makeEl("div", "diff-col");
        const right = makeEl("div", "diff-col");
        for (const ln of hunk.lines || []) {
          if (ln.kind === "ctx") {
            left.append(makeEl("div", "diff-line diff-line-ctx", ln.text));
            right.append(makeEl("div", "diff-line diff-line-ctx", ln.text));
          } else if (ln.kind === "del") {
            left.append(makeEl("div", "diff-line diff-line-del", `- ${ln.text}`));
          } else if (ln.kind === "add") {
            right.append(makeEl("div", "diff-line diff-line-add", `+ ${ln.text}`));
          }
        }
        grid.append(left, right);
        card.append(grid);
      }

      hunksContainer.append(card);
    }
  }

  unifiedBtn.addEventListener("click", () => {
    mode = "unified";
    drawHunks();
  });
  splitBtn.addEventListener("click", () => {
    mode = "split";
    drawHunks();
  });

  drawHunks();
  return root;
}

// 4. Image Gallery with Pick / Remove controls and pagination
function buildGalleryTileSvg(item) {
  const ns = "http://www.w3.org/2000/svg";
  const svg = document.createElementNS(ns, "svg");
  svg.setAttribute("viewBox", "0 0 320 200");
  svg.setAttribute("class", "gallery-svg");
  svg.setAttribute("role", "img");
  svg.setAttribute("aria-label", item.title);

  const bg = document.createElementNS(ns, "rect");
  bg.setAttribute("width", "320");
  bg.setAttribute("height", "200");
  bg.setAttribute("fill", item.swatch || "#efe7dc");
  svg.append(bg);

  const mark = document.createElementNS(ns, "rect");
  mark.setAttribute("x", "96");
  mark.setAttribute("y", "44");
  mark.setAttribute("width", "128");
  mark.setAttribute("height", "112");
  mark.setAttribute("rx", String(item.radius ?? 8));
  mark.setAttribute("fill", "none");
  mark.setAttribute("stroke", item.ink || "#2c2825");
  mark.setAttribute("stroke-width", "6");
  svg.append(mark);

  const slot = document.createElementNS(ns, "line");
  slot.setAttribute("x1", "124");
  slot.setAttribute("y1", "88");
  slot.setAttribute("x2", "196");
  slot.setAttribute("y2", "88");
  slot.setAttribute("stroke", item.accent || "#c45a2d");
  slot.setAttribute("stroke-width", "8");
  slot.setAttribute("stroke-linecap", "round");
  svg.append(slot);

  return svg;
}

export function renderGalleryArtifact(artifact, { onGalleryUpdate, onGalleryDecide }) {
  const root = makeEl("section", "artifact artifact-gallery");
  let page = 0;
  const perPage = artifact.perPage || 3;
  let items = (artifact.items || []).map((x) => ({ ...x }));

  const summary = makeEl("p", "mono-meta");
  const grid = makeEl("div", "gallery-grid");
  const pager = makeEl("div", "gallery-pager");
  root.append(summary, grid, pager);

  function draw() {
    const active = items.filter((it) => !it.removed);
    const pickedCount = active.filter((it) => it.picked).length;
    summary.textContent = `${pickedCount} picked · ${active.length} shown`;

    const sliceState = paginateGallery(active, page, perPage);
    page = sliceState.page;
    grid.replaceChildren();

    for (const item of sliceState.slice) {
      const card = makeEl("article", `gallery-card ${item.picked ? "is-picked" : ""}`);
      const frame = makeEl("div", "gallery-frame");
      if (item.src && safeHref(item.src)) {
        const img = document.createElement("img");
        img.src = item.src;
        img.alt = item.title;
        img.loading = "lazy";
        frame.append(img);
      } else {
        frame.append(buildGalleryTileSvg(item));
      }
      const meta = makeEl("div", "gallery-meta");
      meta.append(makeEl("h4", null, item.title), makeEl("span", "mono-meta", item.caption || ""));

      const controls = makeEl("div", "gallery-actions");
      const pickBtn = makeEl("button", `btn ${item.picked ? "btn-primary" : "btn-secondary"}`, item.picked ? "Picked" : "Pick");
      pickBtn.type = "button";
      const runGalleryAction = async (action, applyLocal) => {
        pickBtn.disabled = true;
        removeBtn.disabled = true;
        try {
          if (typeof onGalleryDecide === "function") {
            const ok = await onGalleryDecide(item.id, action);
            if (ok === false) return;
          }
          applyLocal();
          onGalleryUpdate?.(items);
          draw();
        } catch {
          // Error is reported by caller; keep server-confirmed state.
        } finally {
          pickBtn.disabled = false;
          removeBtn.disabled = false;
        }
      };

      pickBtn.addEventListener("click", () => {
        const action = item.picked ? "reset" : "pick";
        void runGalleryAction(action, () => {
          item.picked = !item.picked;
          item.removed = false;
        });
      });

      const removeBtn = makeEl("button", "btn btn-quiet", "Remove");
      removeBtn.type = "button";
      removeBtn.addEventListener("click", () => {
        void runGalleryAction("remove", () => {
          item.removed = true;
          item.picked = false;
        });
      });

      controls.append(pickBtn, removeBtn);
      card.append(frame, meta, controls);
      grid.append(card);
    }

    pager.replaceChildren();
    const prevBtn = makeEl("button", "btn btn-secondary", "Previous");
    prevBtn.type = "button";
    prevBtn.disabled = sliceState.page <= 0;
    prevBtn.addEventListener("click", () => {
      page = Math.max(0, page - 1);
      draw();
    });

    const indicator = makeEl("span", "mono-meta", `Page ${sliceState.page + 1} of ${sliceState.totalPages}`);

    const nextBtn = makeEl("button", "btn btn-secondary", "Next");
    nextBtn.type = "button";
    nextBtn.disabled = sliceState.page >= sliceState.totalPages - 1;
    nextBtn.addEventListener("click", () => {
      page = Math.min(sliceState.totalPages - 1, page + 1);
      draw();
    });

    pager.append(prevBtn, indicator, nextBtn);
  }

  draw();
  return root;
}

// 5. Dashboard KPI cards + structured table + Motion timeline preview
export function renderDashboardArtifact(artifact) {
  const root = makeEl("section", "artifact artifact-dashboard");

  const kpiGrid = makeEl("div", "kpi-grid");
  for (const kpi of artifact.kpis || []) {
    const card = makeEl("article", "kpi-card");
    card.append(
      makeEl("span", "kpi-label", kpi.label),
      makeEl("strong", "kpi-value", kpi.value),
      makeEl("span", "mono-meta", kpi.delta || ""),
    );
    kpiGrid.append(card);
  }
  root.append(kpiGrid);

  if (artifact.table) {
    const tableWrap = makeEl("div", "table-scroll");
    const table = makeEl("table", "data-table");
    const thead = document.createElement("thead");
    const htr = document.createElement("tr");
    for (const h of artifact.table.headers || []) htr.append(makeEl("th", null, h));
    thead.append(htr);
    const tbody = document.createElement("tbody");
    for (const row of artifact.table.rows || []) {
      const tr = document.createElement("tr");
      for (const cell of row) tr.append(makeEl("td", null, cell));
      tbody.append(tr);
    }
    table.append(thead, tbody);
    tableWrap.append(table);
    root.append(tableWrap);
  }

  const timeline = artifact.timeline || [];
  if (timeline.length > 0) {
    const motionBox = makeEl("section", "motion-box");
    const head = makeEl("div", "motion-head");
    head.append(makeEl("h4", null, "Motion timeline"));

    let activeStep = 0;
    const detail = makeEl("p", "motion-detail");
    const barFill = makeEl("div", "motion-bar-fill");
    const barTrack = makeEl("div", "motion-bar-track");
    barTrack.append(barFill);

    const stepRow = makeEl("div", "motion-steps");

    function selectStep(idx) {
      activeStep = idx;
      const item = timeline[activeStep];
      detail.textContent = `${item.at} · ${item.label} (${item.detail})`;
      const pct = Math.round(((activeStep + 1) / timeline.length) * 100);
      barFill.style.width = `${pct}%`;
      for (const [i, btn] of [...stepRow.children].entries()) {
        btn.classList.toggle("is-active", i === activeStep);
        btn.setAttribute("aria-pressed", i === activeStep ? "true" : "false");
      }
    }

    timeline.forEach((step, idx) => {
      const btn = makeEl("button", "btn btn-quiet motion-step-btn", step.at);
      btn.type = "button";
      btn.addEventListener("click", () => selectStep(idx));
      stepRow.append(btn);
    });

    motionBox.append(head, barTrack, detail, stepRow);
    selectStep(0);
    root.append(motionBox);
  }

  return root;
}
