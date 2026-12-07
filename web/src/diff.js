// Pure unified line diff and artifact revision helpers for Postbox Web PWA.
// Produces structured line edits rendered strictly via textContent (never innerHTML).

const MAX_CELLS = 2e6;
const DEFAULT_CONTEXT = 3;

function splitLines(text) {
  if (!text) return [];
  return String(text).replace(/\r\n?/g, "\n").split("\n");
}

function lcsEdits(a, b) {
  const n = a.length;
  const m = b.length;
  const width = m + 1;
  const table = new Uint32Array((n + 1) * width);

  for (let i = n - 1; i >= 0; i -= 1) {
    for (let j = m - 1; j >= 0; j -= 1) {
      table[i * width + j] =
        a[i] === b[j]
          ? table[(i + 1) * width + j + 1] + 1
          : Math.max(table[(i + 1) * width + j], table[i * width + j + 1]);
    }
  }

  const out = [];
  const pendingAdded = [];
  const flushAdded = () => {
    if (pendingAdded.length > 0) {
      out.push(...pendingAdded.splice(0));
    }
  };

  let i = 0;
  let j = 0;
  while (i < n || j < m) {
    if (i < n && j < m && a[i] === b[j]) {
      flushAdded();
      out.push({ kind: "same", text: a[i] });
      i += 1;
      j += 1;
    } else if (j < m && (i === n || table[i * width + j + 1] >= table[(i + 1) * width + j])) {
      pendingAdded.push({ kind: "add", text: b[j] });
      j += 1;
    } else {
      out.push({ kind: "del", text: a[i] });
      i += 1;
    }
  }
  flushAdded();
  return out;
}

function computeRawEdits(a, b, maxCells) {
  let start = 0;
  let endA = a.length;
  let endB = b.length;

  while (start < endA && start < endB && a[start] === b[start]) start += 1;
  while (endA > start && endB > start && a[endA - 1] === b[endB - 1]) {
    endA -= 1;
    endB -= 1;
  }

  const out = a.slice(0, start).map((text) => ({ kind: "same", text }));
  const midA = a.slice(start, endA);
  const midB = b.slice(start, endB);
  const rough = midA.length * midB.length > maxCells;

  if (rough || midA.length === 0 || midB.length === 0) {
    out.push(
      ...midA.map((text) => ({ kind: "del", text })),
      ...midB.map((text) => ({ kind: "add", text })),
    );
  } else {
    out.push(...lcsEdits(midA, midB));
  }

  out.push(...a.slice(endA).map((text) => ({ kind: "same", text })));
  return { list: out, rough };
}

function foldContext(list, context) {
  const keep = new Uint8Array(list.length);
  for (let i = 0; i < list.length; i += 1) {
    if (list[i].kind === "same") continue;
    const lo = Math.max(0, i - context);
    const hi = Math.min(list.length - 1, i + context);
    for (let k = lo; k <= hi; k += 1) keep[k] = 1;
  }

  const rows = [];
  for (let i = 0; i < list.length; i += 1) {
    if (list[i].kind !== "same" || keep[i]) {
      rows.push(list[i]);
      continue;
    }
    let end = i;
    while (end + 1 < list.length && list[end + 1].kind === "same" && !keep[end + 1]) {
      end += 1;
    }
    rows.push({ kind: "gap", count: end - i + 1 });
    i = end;
  }
  return rows;
}

export function lineDiff(oldText, newText, { context = DEFAULT_CONTEXT, maxCells = MAX_CELLS } = {}) {
  const { list, rough } = computeRawEdits(splitLines(oldText), splitLines(newText), maxCells);
  const hasChange = list.some((row) => row.kind !== "same");
  let added = 0;
  let removed = 0;
  for (const row of list) {
    if (row.kind === "add") added += 1;
    else if (row.kind === "del") removed += 1;
  }
  return {
    rows: hasChange ? foldContext(list, context) : list,
    added,
    removed,
    rough,
  };
}

export function earlierRevision(revisions, rev) {
  if (!Array.isArray(revisions)) return null;
  let best = null;
  for (const item of revisions) {
    if (typeof item?.rev !== "number") continue;
    if (item.rev < rev && (!best || item.rev > best.rev)) {
      best = item;
    }
  }
  return best;
}

export function revisionText(revision) {
  if (!revision || typeof revision !== "object") return "";
  if (typeof revision.body_text === "string" && revision.body_text.length > 0) {
    return revision.body_text;
  }
  const payload = revision.payload && typeof revision.payload === "object" ? revision.payload : null;
  if (payload && typeof payload.markdown === "string") {
    return payload.markdown;
  }
  if (typeof revision.markdown === "string") {
    return revision.markdown;
  }
  if (payload && Array.isArray(payload.files)) {
    const out = [];
    for (const file of payload.files) {
      out.push(`--- ${file.old_path || file.new_path || "file"}`);
      for (const hunk of file.hunks || []) {
        out.push(hunk.header || "@@");
        for (const ln of hunk.lines || []) {
          const prefix = ln.kind === "added" || ln.kind === "add" ? "+" : ln.kind === "removed" || ln.kind === "del" ? "-" : " ";
          out.push(`${prefix}${ln.text ?? ""}`);
        }
      }
    }
    return out.join("\n");
  }
  if (payload) {
    try {
      return JSON.stringify(payload, null, 2);
    } catch {
      return "";
    }
  }
  return "";
}
