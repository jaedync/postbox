// XSS-safe artifact renderers for Postbox Web PWA.
// Never uses innerHTML on untrusted input; all DOM is built with createElement and textContent.

import { earlierRevision, lineDiff, revisionText } from "./diff.js";
import { renderMermaidSvg } from "./mermaid.js";
import { formatDeliveryStatus } from "./state.js";
import { answerRows, draftFor, saveDraft, missingAnswers, transitionSubmission } from "./decisions.js";

const SAFE_URL_RE = /^(https?:\/\/\S+|\/(?![/\\])\S*)$/i;
const MAX_CALLOUT_DEPTH = 3;
let activeLightboxCleanup = null;

const CALLOUT_LABELS = Object.freeze({
  note: "Note",
  tip: "Tip",
  important: "Important",
  warning: "Warning",
  caution: "Caution",
});

export function splitMatchSegments(text, query) {
  const source = String(text ?? "");
  const needle = String(query || "").trim();
  if (!needle) return [{ text: source, match: false }];

  const lower = source.toLowerCase();
  const qLower = needle.toLowerCase();
  const segments = [];
  let cursor = 0;

  while (cursor < source.length) {
    const idx = lower.indexOf(qLower, cursor);
    if (idx < 0) {
      segments.push({ text: source.slice(cursor), match: false });
      break;
    }
    if (idx > cursor) {
      segments.push({ text: source.slice(cursor, idx), match: false });
    }
    segments.push({ text: source.slice(idx, idx + needle.length), match: true });
    cursor = idx + needle.length;
  }

  return segments.length > 0 ? segments : [{ text: source, match: false }];
}

export function safeHref(raw) {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  if (trimmed.startsWith("//") || trimmed.startsWith("/\\")) return null;
  for (let i = 0; i < trimmed.length; i += 1) {
    const code = trimmed.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f || code === 0x20) return null;
  }
  return SAFE_URL_RE.test(trimmed) ? trimmed : null;
}

// Bound the whole data URL by Axum's JSON body limit, as in postbox-artifacts/src/media.rs.
const MAX_DATA_IMAGE_BYTES = 2 * 1024 * 1024;
const DATA_IMAGE = /^data:image\/(?:png|jpeg|webp|gif);base64,([a-z0-9+/]+={0,2})$/i;

export function safeImageSrc(raw) {
  if (typeof raw !== "string") return null;
  if (!/^data:/i.test(raw)) return safeHref(raw);
  if (raw.length > MAX_DATA_IMAGE_BYTES) return null;
  const payload = DATA_IMAGE.exec(raw)?.[1];
  if (!payload || payload.length % 4 !== 0) return null;
  // Only the last quartet can have padding. Reject nonzero discarded bits like Rust's STANDARD decoder.
  const tail = payload.slice(-4);
  return btoa(atob(tail)) === tail ? raw : null;
}

function isTableSeparatorLine(line) {
  return /^\s*\|?(\s*:?-+:?\s*\|)+\s*:?-+:?\s*\|?\s*$/.test(line);
}

function isHorizontalRuleLine(line) {
  return /^\s*(?:---+|\*\*\*+|___+)\s*$/.test(line);
}

function isBlockStart(lines, i) {
  const line = lines[i];
  if (!line || !line.trim()) return true;
  if (/^\s*```/.test(line)) return true;
  if (/^(#{1,6})\s+\S/.test(line)) return true;
  if (isHorizontalRuleLine(line)) return true;
  if (/^\s*>\s?/.test(line)) return true;
  if (/^\s*[-*+]\s+/.test(line)) return true;
  if (/^\s*\d+\.\s+/.test(line)) return true;
  if (/^\s*!\[([^\]]*)\]\(([^)\s]+)\)\s*$/.test(line)) return true;
  if (line.includes("|") && i + 1 < lines.length && isTableSeparatorLine(lines[i + 1])) return true;
  return false;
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

    // Fenced code block (accept any info string, e.g. c++, ts title="foo")
    const fence = line.match(/^\s*```(.*)$/);
    if (fence) {
      const lang = (fence[1] || "").trim().split(/\s+/)[0] || "";
      const codeLines = [];
      i += 1;
      while (i < lines.length && !/^\s*```\s*$/.test(lines[i])) {
        codeLines.push(lines[i]);
        i += 1;
      }
      if (i < lines.length) i += 1;
      blocks.push({ id: `blk-${blocks.length}`, type: "code", lang, text: codeLines.join("\n") });
      continue;
    }

    // Heading (must contain non-whitespace heading text)
    const heading = line.match(/^(#{1,6})\s+(\S.*)$/);
    if (heading) {
      blocks.push({ id: `blk-${blocks.length}`, type: "heading", level: heading[1].length, text: heading[2].trim() });
      i += 1;
      continue;
    }

    // Horizontal rule
    if (isHorizontalRuleLine(line)) {
      blocks.push({ id: `blk-${blocks.length}`, type: "hr" });
      i += 1;
      continue;
    }

    // Blockquote / GitHub-style callout
    if (/^\s*>\s?/.test(line)) {
      const quoteLines = [];
      while (i < lines.length && /^\s*>\s?/.test(lines[i])) {
        quoteLines.push(lines[i].replace(/^\s*>\s?/, ""));
        i += 1;
      }
      const firstLine = (quoteLines[0] || "").trim();
      const calloutMatch = firstLine.match(/^\[!(NOTE|TIP|IMPORTANT|WARNING|CAUTION)\]\s*(.*)$/i);
      if (calloutMatch) {
        const variant = calloutMatch[1].toLowerCase();
        const restLines = [];
        if (calloutMatch[2].trim()) restLines.push(calloutMatch[2].trim());
        for (let k = 1; k < quoteLines.length; k += 1) {
          restLines.push(quoteLines[k]);
        }
        blocks.push({
          id: `blk-${blocks.length}`,
          type: "callout",
          variant,
          title: CALLOUT_LABELS[variant] || variant,
          text: restLines.join("\n").trim(),
        });
      } else {
        blocks.push({
          id: `blk-${blocks.length}`,
          type: "blockquote",
          text: quoteLines.join("\n").trim(),
        });
      }
      continue;
    }

    // Standalone image block: ![alt](url)
    const imgMatch = line.match(/^\s*!\[([^\]]*)\]\(([^)\s]+)\)\s*$/);
    if (imgMatch) {
      blocks.push({
        id: `blk-${blocks.length}`,
        type: "image",
        alt: imgMatch[1].trim(),
        url: imgMatch[2].trim(),
      });
      i += 1;
      continue;
    }

    // Markdown table
    if (line.includes("|") && i + 1 < lines.length && isTableSeparatorLine(lines[i + 1])) {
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

    // Ordered list
    const olStart = line.match(/^\s*(\d+)\.\s+(.*)$/);
    if (olStart) {
      const start = Number.parseInt(olStart[1], 10) || 1;
      const items = [];
      while (i < lines.length) {
        const itemMatch = lines[i].match(/^\s*\d+\.\s+(.*)$/);
        if (itemMatch) {
          items.push(itemMatch[1].trim());
          i += 1;
        } else if (items.length > 0 && /^\s{2,}\S/.test(lines[i]) && !/^\s*[-*+]\s+/.test(lines[i])) {
          items[items.length - 1] = `${items[items.length - 1]}\n${lines[i].trim()}`;
          i += 1;
        } else {
          break;
        }
      }
      blocks.push({ id: `blk-${blocks.length}`, type: "ordered_list", start, items });
      continue;
    }

    // Unordered list
    if (/^\s*[-*+]\s+/.test(line)) {
      const items = [];
      while (i < lines.length) {
        const itemMatch = lines[i].match(/^\s*[-*+]\s+(.*)$/);
        if (itemMatch) {
          items.push(itemMatch[1].trim());
          i += 1;
        } else if (items.length > 0 && /^\s{2,}\S/.test(lines[i]) && !/^\s*\d+\.\s+/.test(lines[i])) {
          items[items.length - 1] = `${items[items.length - 1]}\n${lines[i].trim()}`;
          i += 1;
        } else {
          break;
        }
      }
      blocks.push({ id: `blk-${blocks.length}`, type: "list", items });
      continue;
    }

    // Paragraph (preserve intentional line breaks; always consume at least one line)
    const para = [];
    while (i < lines.length && (para.length === 0 || !isBlockStart(lines, i))) {
      const cleanLine = lines[i].replace(/\\\s*$/, "").trim();
      para.push(cleanLine);
      i += 1;
    }
    blocks.push({ id: `blk-${blocks.length}`, type: "paragraph", text: para.join("\n") });
  }

  return blocks;
}

export function parseInlineTokens(text) {
  const input = String(text || "");
  const tokens = [];
  const pattern =
    /(`[^`\n]+`|!\[[^\]]*\]\([^)\s]+\)|\[[^\]]+\]\([^)\s]+\)|\*\*[^*\n]+\*\*|\*[^*\s](?:[^*\n]*[^*\s])?\*|\n)/g;
  let last = 0;

  for (const match of input.matchAll(pattern)) {
    const start = match.index ?? 0;
    if (start > last) {
      tokens.push({ type: "text", text: input.slice(last, start) });
    }
    const raw = match[0];
    if (raw === "\n") {
      tokens.push({ type: "br" });
    } else if (raw.startsWith("`")) {
      tokens.push({ type: "code", text: raw.slice(1, -1) });
    } else if (raw.startsWith("![")) {
      const imgMatch = raw.match(/^!\[([^\]]*)\]\(([^)\s]+)\)$/);
      if (imgMatch) {
        tokens.push({ type: "image", alt: imgMatch[1], src: safeImageSrc(imgMatch[2]) });
      }
    } else if (raw.startsWith("**")) {
      tokens.push({ type: "strong", text: raw.slice(2, -2) });
    } else if (raw.startsWith("*")) {
      tokens.push({ type: "em", text: raw.slice(1, -1) });
    } else {
      const linkMatch = raw.match(/^\[([^\]]+)\]\(([^)\s]+)\)$/);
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

const reportedImageErrors = new Set();
function imageUnavailable(reason = "Invalid or unsupported image source.") {
  // Never log a private URL or its payload. A redraw must not repeat a warning.
  if (!reportedImageErrors.has(reason)) {
    reportedImageErrors.add(reason);
    console.warn("Image unavailable:", reason);
  }
  return makeEl("span", "image-unavailable", "Image unavailable");
}

function buildImage(src, alt, cls = "", loading = "lazy") {
  const url = safeImageSrc(src);
  if (!url) return imageUnavailable();
  const img = makeEl("img", cls);
  img.alt = alt || "";
  img.loading = loading;
  img.addEventListener("error", () => {
    img.replaceWith(imageUnavailable("Could not load or decode the image."));
  }, { once: true });
  img.src = url;
  return img;
}

function openMediaLightbox(src, alt, caption) {
  if (typeof document === "undefined" || !document.body) return;

  if (typeof activeLightboxCleanup === "function") {
    activeLightboxCleanup();
  } else {
    const existing = document.querySelector?.(".media-lightbox");
    if (existing && typeof existing.remove === "function") existing.remove();
  }

  const backdrop = makeEl("div", "media-lightbox");
  backdrop.setAttribute("role", "dialog");
  backdrop.setAttribute("aria-modal", "true");
  backdrop.setAttribute("aria-label", alt || caption || "Image preview");

  const closeBtn = makeEl("button", "btn btn-secondary media-lightbox-close", "Close");
  closeBtn.type = "button";
  closeBtn.setAttribute("aria-label", "Close image preview");

  const figure = makeEl("figure", "media-lightbox-figure");
  figure.append(buildImage(src, alt, "media-lightbox-img", "eager"));
  if (caption || alt) {
    figure.append(makeEl("figcaption", "media-lightbox-caption", caption || alt));
  }

  const cleanup = () => {
    document.removeEventListener?.("keydown", onKeyDown);
    if (typeof backdrop.remove === "function") backdrop.remove();
    if (activeLightboxCleanup === cleanup) activeLightboxCleanup = null;
  };
  const onKeyDown = (ev) => {
    if (ev.key === "Escape") cleanup();
  };

  activeLightboxCleanup = cleanup;
  closeBtn.addEventListener("click", cleanup);
  backdrop.addEventListener("click", (ev) => {
    if (ev.target === backdrop) cleanup();
  });
  document.addEventListener?.("keydown", onKeyDown);

  backdrop.append(closeBtn, figure);
  document.body.append(backdrop);
  if (typeof closeBtn.focus === "function") closeBtn.focus();
}

function buildZoomableImageFigure(src, alt, caption, extraCls = "") {
  const img = buildImage(src, alt, "md-figure-img");
  if (img.tagName !== "IMG") return img;
  const fig = makeEl("figure", `md-figure ${extraCls}`.trim());
  const frame = makeEl("div", "md-figure-frame");
  img.tabIndex = 0;
  img.setAttribute("role", "button");
  img.setAttribute("aria-label", alt ? `Zoom image: ${alt}` : "Zoom image");
  const triggerZoom = () => openMediaLightbox(img.src, alt || "", caption || "");
  img.addEventListener("click", triggerZoom);
  img.addEventListener("keydown", (ev) => {
    if (ev.key === "Enter" || ev.key === " ") {
      ev.preventDefault();
      triggerZoom();
    }
  });
  frame.append(img);
  fig.append(frame);
  const capText = caption || alt;
  if (capText) {
    fig.append(makeEl("figcaption", "md-figcaption", capText));
  }
  return fig;
}

function renderMermaidBlock(source) {
  const svg = renderMermaidSvg(source);
  if (svg) {
    const box = makeEl("div", "md-mermaid");
    box.append(svg);
    return box;
  }
  const wrap = makeEl("div", "md-mermaid-fallback");
  const pre = makeEl("pre", "md-pre");
  const code = makeEl("code", null, String(source || ""));
  pre.append(code);
  wrap.append(pre);
  return wrap;
}

function renderMarkdownBlockContent(blk, depth = 0) {
  if (blk.type === "heading") {
    const h = document.createElement(`h${Math.min(4, Math.max(2, blk.level + 1))}`);
    h.className = "md-heading";
    appendInline(h, blk.text);
    return h;
  }
  if (blk.type === "hr") {
    return makeEl("hr", "md-hr");
  }
  if (blk.type === "code") {
    if (String(blk.lang || "").toLowerCase() === "mermaid") {
      return renderMermaidBlock(blk.text);
    }
    const pre = makeEl("pre", "md-pre");
    const code = makeEl("code", null, blk.text);
    pre.append(code);
    return pre;
  }
  if (blk.type === "blockquote") {
    const bq = makeEl("blockquote", "md-blockquote");
    const p = makeEl("p", "md-p");
    appendInline(p, blk.text);
    bq.append(p);
    return bq;
  }
  if (blk.type === "callout") {
    if (depth >= MAX_CALLOUT_DEPTH) {
      const bq = makeEl("blockquote", "md-blockquote");
      const p = makeEl("p", "md-p");
      appendInline(p, blk.text || blk.title);
      bq.append(p);
      return bq;
    }
    const aside = makeEl("aside", `md-callout md-callout-${blk.variant}`);
    aside.append(makeEl("div", "md-callout-title", blk.title));
    if (blk.text) {
      const body = makeEl("div", "md-callout-body");
      body.append(renderMarkdownFragment(blk.text, depth + 1));
      aside.append(body);
    }
    return aside;
  }
  if (blk.type === "image") {
    return buildZoomableImageFigure(blk.url, blk.alt, blk.alt);
  }
  if (blk.type === "ordered_list") {
    const ol = makeEl("ol", "md-list md-list-ordered");
    if (blk.start && blk.start !== 1) ol.start = blk.start;
    for (const item of blk.items) {
      const li = document.createElement("li");
      appendInline(li, item);
      ol.append(li);
    }
    return ol;
  }
  if (blk.type === "list") {
    const ul = makeEl("ul", "md-list");
    for (const item of blk.items) {
      const li = document.createElement("li");
      appendInline(li, item);
      ul.append(li);
    }
    return ul;
  }
  if (blk.type === "table") {
    const scroll = makeEl("div", "table-scroll");
    scroll.tabIndex = 0;
    scroll.setAttribute("role", "region");
    scroll.setAttribute("aria-label", "Table");
    const table = makeEl("table", "data-table");
    const thead = document.createElement("thead");
    const htr = document.createElement("tr");
    for (const cell of blk.headers) {
      const th = document.createElement("th");
      appendInline(th, cell);
      htr.append(th);
    }
    thead.append(htr);
    const tbody = document.createElement("tbody");
    for (const row of blk.rows) {
      const tr = document.createElement("tr");
      for (const cell of row) {
        const td = document.createElement("td");
        appendInline(td, cell);
        tr.append(td);
      }
      tbody.append(tr);
    }
    table.append(thead, tbody);
    scroll.append(table);
    return scroll;
  }
  const p = makeEl("p", "md-p");
  appendInline(p, blk.text);
  return p;
}

/**
 * Render safe Markdown blocks into a DOM fragment for forms, forum posts, and descriptions (zero innerHTML).
 */
export function renderMarkdownFragment(markdown, depth = 0) {
  const frag = document.createDocumentFragment();
  const blocks = parseMarkdownBlocks(formatMessageBody(markdown));
  for (const blk of blocks) {
    const wrap = makeEl("div", "md-block");
    wrap.append(renderMarkdownBlockContent(blk, depth));
    frag.append(wrap);
  }
  return frag;
}

export function renderFormMediaList(mediaItems) {
  if (!Array.isArray(mediaItems) || mediaItems.length === 0) return null;
  const list = makeEl("div", "form-media-list");
  let count = 0;

  for (const item of mediaItems) {
    if (!item || typeof item !== "object") continue;
    const kind = String(item.kind || "").toLowerCase();

    if (kind === "image") {
      list.append(buildZoomableImageFigure(item.url, item.alt || "", item.caption || "", "form-media-item form-media-image"));
      count += 1;
    } else if (kind === "video") {
      const safeUrl = safeHref(item.url);
      if (!safeUrl) continue;
      const fig = makeEl("figure", "form-media-item form-media-video");
      const video = document.createElement("video");
      video.src = safeUrl;
      video.controls = true;
      video.playsInline = true;
      video.setAttribute("playsinline", "");
      video.preload = "metadata";
      video.className = "form-media-video-el";
      if (item.poster) {
        const safePoster = safeImageSrc(item.poster);
        if (safePoster) video.poster = safePoster;
        else fig.append(imageUnavailable());
      }
      if (item.autoplay_muted) {
        video.autoplay = true;
        video.muted = true;
        video.loop = true;
      }
      fig.append(video);
      if (item.caption) {
        fig.append(makeEl("figcaption", "md-figcaption", item.caption));
      }
      list.append(fig);
      count += 1;
    } else if (kind === "diagram") {
      const src = String(item.source || "");
      if (!src.trim()) continue;
      const fig = makeEl("figure", "form-media-item form-media-diagram");
      const fmt = String(item.format || "mermaid").toLowerCase();
      if (fmt === "mermaid") {
        fig.append(renderMermaidBlock(src));
      } else {
        const pre = makeEl("pre", "md-pre");
        pre.append(makeEl("code", null, src));
        fig.append(pre);
      }
      if (item.caption) {
        fig.append(makeEl("figcaption", "md-figcaption", item.caption));
      }
      list.append(fig);
      count += 1;
    }
  }

  return count > 0 ? list : null;
}

export function validateFormSubmission(schema, values, { feedback = '', allowPartial = false } = {}) {
  const fields = schema.fields ?? [];
  const missing = missingAnswers(fields, values);
  if (missing.length && !allowPartial) {
    const errors = missing.map(field => ({ field: field.id, label: field.label || field.id }));
    return { ok: false, errors };
  }
  const confirmations = fields.filter(field => (field.kind ?? field.type) === 'confirm');
  const answered = value => value != null && (Array.isArray(value) ? value.length : String(value).trim());
  const payload = {
    server_rev: schema.server_rev ?? 1,
    answers: Object.fromEntries(Object.entries(values).filter(([, value]) => answered(value))),
    human_confirmed: !missing.length && confirmations.length > 0 && confirmations.every(f => values[f.id] === true),
  };
  if (feedback.trim()) payload.feedback = feedback;
  if (missing.length) payload.allow_partial = true;
  const revision = schema.artifact_rev ?? schema.rev;
  if (revision != null) payload.artifact_rev = revision;
  return { ok: true, errors: [], payload };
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

function appendInline(parent, text, { allowImages = true } = {}) {
  for (const tok of parseInlineTokens(text)) {
    if (tok.type === "text") {
      parent.append(typeof document.createTextNode === "function" ? document.createTextNode(tok.text) : tok.text);
    } else if (tok.type === "br") {
      parent.append(document.createElement("br"));
    } else if (tok.type === "code") {
      const code = document.createElement("code");
      code.textContent = tok.text;
      parent.append(code);
    } else if (tok.type === "strong") {
      const strong = document.createElement("strong");
      strong.textContent = tok.text;
      parent.append(strong);
    } else if (tok.type === "em") {
      const em = document.createElement("em");
      em.textContent = tok.text;
      parent.append(em);
    } else if (tok.type === "image") {
      if (allowImages) {
        parent.append(buildZoomableImageFigure(tok.src, tok.alt, tok.alt, "md-figure-inline"));
      } else if (tok.alt) {
        parent.append(typeof document.createTextNode === "function" ? document.createTextNode(tok.alt) : tok.alt);
      }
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

function clearFindMarks(container) {
  const marks = [...container.querySelectorAll("mark.find-mark")];
  for (const mark of marks) {
    mark.replaceWith(document.createTextNode(mark.textContent || ""));
  }
  container.normalize();
}

function applyFindMarks(container, query) {
  clearFindMarks(container);
  const trimmed = String(query || "").trim();
  if (!trimmed) return [];

  const walker = document.createTreeWalker(container, NodeFilter.SHOW_TEXT, {
    acceptNode(node) {
      const parent = node.parentElement;
      if (!parent) return NodeFilter.FILTER_REJECT;
      if (parent.closest(".md-comments, .artifact-find-bar, .revision-bar, button, input, textarea, select")) {
        return NodeFilter.FILTER_REJECT;
      }
      if (!node.nodeValue || !node.nodeValue.toLowerCase().includes(trimmed.toLowerCase())) {
        return NodeFilter.FILTER_SKIP;
      }
      return NodeFilter.FILTER_ACCEPT;
    },
  });

  const targets = [];
  let cur = walker.nextNode();
  while (cur) {
    targets.push(cur);
    cur = walker.nextNode();
  }

  const marks = [];
  for (const textNode of targets) {
    const segs = splitMatchSegments(textNode.nodeValue, trimmed);
    const frag = document.createDocumentFragment();
    for (const seg of segs) {
      if (seg.match) {
        const mark = makeEl("mark", "find-mark", seg.text);
        marks.push(mark);
        frag.append(mark);
      } else if (seg.text) {
        frag.append(document.createTextNode(seg.text));
      }
    }
    textNode.replaceWith(frag);
  }
  return marks;
}

function createFindBar(contentRoot) {
  const bar = makeEl("div", "artifact-find-bar");
  const input = makeEl("input", "text-input artifact-find-input");
  input.type = "search";
  input.placeholder = "Find in document";
  input.setAttribute("aria-label", "Find in document");

  const status = makeEl("span", "meta-text find-status", "");
  status.setAttribute("role", "status");
  status.hidden = true;

  const prevBtn = makeEl("button", "btn btn-quiet find-nav-btn", "Prev");
  prevBtn.type = "button";
  prevBtn.hidden = true;

  const nextBtn = makeEl("button", "btn btn-quiet find-nav-btn", "Next");
  nextBtn.type = "button";
  nextBtn.hidden = true;

  let marks = [];
  let active = 0;

  function setCurrent(idx) {
    if (marks.length === 0) return;
    marks[active]?.classList.remove("is-current");
    active = (idx + marks.length) % marks.length;
    marks[active].classList.add("is-current");
    status.textContent = `${active + 1} of ${marks.length}`;
    if (typeof marks[active].scrollIntoView === "function") {
      marks[active].scrollIntoView({ block: "center", inline: "nearest" });
    }
  }

  function runFind() {
    const q = input.value.trim();
    marks = applyFindMarks(contentRoot, q);
    if (!q) {
      status.hidden = true;
      prevBtn.hidden = true;
      nextBtn.hidden = true;
      return;
    }
    status.hidden = false;
    prevBtn.hidden = marks.length < 2;
    nextBtn.hidden = marks.length < 2;
    if (marks.length === 0) {
      status.textContent = "0 matches";
    } else {
      setCurrent(0);
    }
  }

  input.addEventListener("input", runFind);
  input.addEventListener("keydown", (e) => {
    if (e.key === "Enter" && marks.length > 0) {
      e.preventDefault();
      setCurrent(active + (e.shiftKey ? -1 : 1));
    }
  });
  prevBtn.addEventListener("click", () => setCurrent(active - 1));
  nextBtn.addEventListener("click", () => setCurrent(active + 1));

  bar.append(input, status, prevBtn, nextBtn);
  return { bar, rerun: runFind };
}

function renderRevisionDiffPanel(revisions, selectedRev) {
  const panel = makeEl("div", "revision-diff-panel");
  const current = revisions.find((r) => r.rev === selectedRev);
  const prev = earlierRevision(revisions, selectedRev);
  if (!current || !prev) {
    panel.append(makeEl("p", "meta-text", "No earlier revision available to compare."));
    return panel;
  }

  const diff = lineDiff(revisionText(prev), revisionText(current));
  const summaryText =
    diff.added === 0 && diff.removed === 0
      ? `No text changes from Rev ${prev.rev} to Rev ${current.rev}.`
      : `Comparing Rev ${prev.rev} to Rev ${current.rev}: +${diff.added} / -${diff.removed} lines${
          diff.rough ? " (large change shown whole)" : ""
        }.`;
  panel.append(makeEl("p", "meta-text revision-diff-summary", summaryText));

  const linesBox = makeEl("div", "diff-lines revision-diff-lines");
  for (const row of diff.rows) {
    if (row.kind === "gap") {
      linesBox.append(makeEl("div", "diff-line diff-line-gap", `${row.count} unchanged lines`));
      continue;
    }
    const kindCls = row.kind === "add" ? "add" : row.kind === "del" ? "del" : "ctx";
    const lineEl = makeEl("div", `diff-line diff-line-${kindCls}`);
    const prefix = row.kind === "add" ? "+" : row.kind === "del" ? "-" : " ";
    lineEl.append(makeEl("span", "diff-gutter", prefix), makeEl("code", null, row.text));
    linesBox.append(lineEl);
  }
  panel.append(linesBox);
  return panel;
}

function attachRevisionBar(root, artifact, { onRenderContent, onAfterChange }) {
  const revisions = Array.isArray(artifact?.revisions)
    ? [...artifact.revisions].sort((a, b) => (a.rev || 0) - (b.rev || 0))
    : [];
  if (revisions.length <= 1) {
    return null;
  }

  const latestRev = revisions[revisions.length - 1].rev;
  let selectedRev = latestRev;
  let comparing = false;

  const bar = makeEl("div", "revision-bar");
  const label = makeEl("span", "meta-text revision-label");

  const select = makeEl("select", "rev-select");
  select.setAttribute("aria-label", "Select artifact revision");
  for (const item of [...revisions].reverse()) {
    const opt = document.createElement("option");
    opt.value = String(item.rev);
    opt.textContent = item.rev === latestRev ? `Rev ${item.rev} (latest)` : `Rev ${item.rev}`;
    select.append(opt);
  }
  select.value = String(selectedRev);

  const compareBtn = makeEl("button", "btn btn-secondary revision-compare-btn", "Compare");
  compareBtn.type = "button";
  compareBtn.setAttribute("aria-pressed", "false");

  function syncBar() {
    const prev = earlierRevision(revisions, selectedRev);
    label.textContent = `Rev ${selectedRev} of ${revisions.length}`;
    compareBtn.disabled = !prev;
    if (!prev) comparing = false;
    compareBtn.setAttribute("aria-pressed", comparing ? "true" : "false");
    compareBtn.classList.toggle("is-active", comparing);

    if (comparing) {
      onRenderContent(null, renderRevisionDiffPanel(revisions, selectedRev));
    } else {
      const chosen = revisions.find((r) => r.rev === selectedRev) || null;
      onRenderContent(chosen, null);
    }
    onAfterChange?.();
  }

  select.addEventListener("change", () => {
    selectedRev = Number(select.value) || latestRev;
    syncBar();
  });
  compareBtn.addEventListener("click", () => {
    comparing = !comparing;
    syncBar();
  });

  bar.append(label, select, compareBtn);
  root.append(bar);
  syncBar();
  return bar;
}

// 1. Markdown report with anchored inline comments, revision history, and in-page find
export function renderMarkdownArtifact(artifact, { onAddComment }) {
  const root = makeEl("section", "artifact artifact-markdown");
  const bodyHost = makeEl("div", "artifact-body-host");
  const findCtrl = createFindBar(bodyHost);

  const commentsByAnchor = new Map();
  for (const c of artifact.comments || []) {
    const anchorKey = c.anchor ?? c.anchor_target ?? "blk-0";
    const list = commentsByAnchor.get(anchorKey) || [];
    list.push(c);
    commentsByAnchor.set(anchorKey, list);
  }

  function drawMarkdown(markdownSource) {
    bodyHost.replaceChildren();
    const blocks = parseMarkdownBlocks(markdownSource || "");

    for (const blk of blocks) {
      const wrap = makeEl("div", "md-block");
      wrap.dataset.anchor = blk.id;

      const contentNode = renderMarkdownBlockContent(blk);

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
      bodyHost.append(wrap);
    }
  }

  const hasRevBar = attachRevisionBar(root, artifact, {
    onRenderContent: (chosenRev, diffPanel) => {
      if (diffPanel) {
        bodyHost.replaceChildren(diffPanel);
      } else if (chosenRev) {
        drawMarkdown(revisionText(chosenRev));
      } else {
        drawMarkdown(artifact.markdown || "");
      }
    },
    onAfterChange: () => findCtrl.rerun(),
  });

  if (!hasRevBar) {
    drawMarkdown(artifact.markdown || "");
  }

  root.append(findCtrl.bar, bodyHost);
  return root;
}

function renderAnswer(artifact, {delivery, onNext, onEdit, nextLabel, status, previousRequest, requester}) {
  const receipt = makeEl("section", "artifact artifact-form answer-receipt");
  const partialConsent = artifact.unanswered?.length && artifact.fields.some(f => (f.kind ?? f.type) === 'confirm');
  const title = previousRequest ? "Previous answer" : partialConsent ? "No approval granted" : "Your answer";
  receipt.setAttribute("aria-label", title);
  if (previousRequest) {
    receipt.append(makeEl("p", "banner banner-warn", "This request needs a new form from the agent."));
  }
  receipt.tabIndex = -1;
  const record = makeEl("dl", "receipt-values");
  const rows = answerRows(artifact.fields, artifact.answers);
  for (const row of rows) {
    const redundant = !partialConsent && rows.length === 1 && /^(your decision|your answer|approval|decision)$/i.test(row.label);
    const label = partialConsent && /^approval$/i.test(row.label) ? 'Your selection' : row.label;
    record.append(makeEl("dt", redundant ? "sr-only" : null, label));
    for (const value of row.values) record.append(makeEl("dd", null, value));
  }
  if (!rows.length && !artifact.feedback && !artifact.unanswered?.length) {
    record.append(makeEl('dt', null, 'No selection'));
  }
  const showRequester = !partialConsent && !previousRequest && requester;
  const heading = makeEl('h3', 'receipt-heading', showRequester ? 'Your answer to ' + requester : title);
  const at = new Date(artifact.submittedAt * 1000);
  const revision = artifact.artifact_rev ?? artifact.rev ?? 1;
  const saved = makeEl("p", "receipt-saved");
  if (rows.length === 1) receipt.className += " one-answer";
  const today = at.toDateString() === new Date().toDateString();
  const time = makeEl("time", null, at.toLocaleString(undefined, today ? {timeStyle:"short"} : {dateStyle:"medium", timeStyle:"short"}));
  time.title = at.toLocaleString();
  time.dateTime = at.toISOString();
  const version = makeEl("span", null, "Revision " + revision);
  version.hidden = revision === 1;
  saved.append(version, time);
  const slip = makeEl('div', partialConsent ? 'answer-slip incomplete-consent' : 'answer-slip');
  slip.append(heading, record, saved);
  if (!rows.length && !record.children.length) record.hidden = true;
  if (artifact.feedback) {
    const feedback = makeEl('div', 'receipt-note');
    if (rows.length) feedback.append(makeEl('span', null, 'Additional feedback'));
    feedback.append(makeEl('p', 'receipt-feedback', artifact.feedback));
    slip.append(feedback);
  }
  if (artifact.unanswered?.length) {
    const names = artifact.unanswered.map(id => artifact.fields.find(f => f.id === id)?.label || id);
    slip.append(makeEl('p', 'receipt-unanswered', 'Unanswered: ' + names.join(', ')));
  }
  receipt.append(slip);

  const timeline = makeEl("div", "form-submit-status form-delivery-bar");
  timeline.setAttribute("role", "status");
  const info = formatDeliveryStatus(delivery);
  if (info && info.stage !== "waiting_human") {
    const pill = makeEl("span", "delivery-pill delivery-pill-" + info.tone, info.label);
    pill.dataset.deliveryStage = info.stage;
    timeline.append(pill);
  }
  const work = makeEl("span", "receipt-work", status || "");
  work.hidden = !status;
  timeline.append(work);
  slip.append(timeline);
  const actions = makeEl("div", "receipt-actions");
  if (onEdit && !previousRequest) {
    const edit = makeEl("button", "btn btn-secondary form-edit", "Edit answer");
    edit.type = "button";
    edit.addEventListener("click", onEdit);
    actions.append(edit);
  }
  if (onNext) {
    const next = makeEl("button", "btn btn-primary form-next", nextLabel || "Next request");
    next.type = "button";
    next.addEventListener("click", onNext);
    actions.append(next);
  }
  receipt.append(actions);
  return receipt;
}

function initialValues(fields, draft, previous) {
  const values = Object.create(null);
  for (const field of fields) {
    const kind = field.kind ?? field.type;
    const initial = Object.hasOwn(draft.values, field.id) ? draft.values[field.id] :
      previous && Object.hasOwn(previous, field.id) ? previous[field.id] : field.default;
    if (kind === "confirm") values[field.id] = draft.values[field.id] ?? null;
    else if (kind === "multi") values[field.id] = Array.isArray(initial) ? [...initial] : [];
    else if (kind === "scale") values[field.id] = initial ?? field.min ?? 1;
    else values[field.id] = initial ?? "";
  }
  return values;
}

const FEEDBACK_LIMIT = 4000;

function addFeedback(form, value) {
  const label = makeEl('label', 'form-feedback');
  const title = makeEl('span', 'form-label', 'Additional feedback');
  title.append(makeEl('span', 'optional-label', 'Optional'));
  const area = makeEl('textarea', 'text-area');
  area.rows = 2;
  // Native maxlength truncates pasted instructions without telling the sender.
  area.value = value;
  const error = makeEl('span', 'feedback-error');
  error.setAttribute('role', 'alert');
  error.id = 'feedback-limit';
  area.setAttribute('aria-describedby', error.id);
  function validate() {
    const excess = Array.from(area.value).length - FEEDBACK_LIMIT;
    error.hidden = excess <= 0;
    error.textContent = excess > 0 ? 'Remove ' + excess + (excess === 1 ? ' character.' : ' characters.') : '';
    area.setAttribute('aria-invalid', String(excess > 0));
    return excess <= 0;
  }
  area.addEventListener('input', validate);
  validate();
  label.append(title, area, error);
  form.append(label);
  return { area, validate };
}

function addSendControls(form, onCancel) {
  const actions = makeEl('div', 'form-actions');
  const notice = makeEl('p', 'partial-notice');
  notice.setAttribute('role', 'alert');
  const submit = makeEl('button', 'btn btn-primary', 'Submit');
  submit.type = 'submit';
  const review = makeEl('button', 'btn btn-primary', 'Review');
  const override = makeEl('button', 'btn btn-secondary', 'Send anyway');
  review.type = override.type = 'button';
  notice.hidden = override.hidden = review.hidden = true;
  const cancel = makeEl('button', 'btn btn-secondary cancel-edit', 'Cancel edit');
  cancel.type = 'button';
  if (onCancel) {
    cancel.addEventListener('click', onCancel);
    actions.append(cancel);
  }
  actions.append(notice, override, review, submit);
  form.append(actions);
  return {actions, submit, notice, review, override, cancel};
}

function updateControls(form, {submit, notice, review, override, cancel}, feedback, mode) {
  const busy = mode === 'sending';
  const warning = mode === 'review';
  notice.hidden = override.hidden = review.hidden = !warning;
  submit.hidden = warning;
  cancel.hidden = warning || busy;
  submit.disabled = feedback.disabled = busy;
  submit.textContent = busy ? 'Sending…' : 'Submit';
  for (const group of form.querySelectorAll('fieldset')) group.disabled = busy;
}

function showOmissions(form, {actions, notice, review}, feedback, count, fields) {
  const consent = fields.some(f => (f.kind ?? f.type) === 'confirm');
  notice.textContent = (count === 1 ? '1 question is unanswered.' : count + ' questions are unanswered.') +
    (consent ? ' Sending now will not grant approval.' : '');
  review.focus({ preventScroll:true });
  // Move only enough to clear the sticky actions. Do not expose the discussion
  // below the form, or scroll to the end of a long questionnaire.
  const field = feedback.getBoundingClientRect();
  const bar = actions.getBoundingClientRect();
  if (field.top < bar.bottom && field.bottom > bar.top) form.scrollIntoView({ block: 'end' });
}

function keepInputVisible(form, actions) {
  form.addEventListener('focusin', ({target}) => {
    if (target.tagName !== 'TEXTAREA') return;
    // Finish scrolling before typing begins. A deferred adjustment moves an active selection.
    const pane = form.closest('#detail-pane');
    if (!pane || document.activeElement !== target) return;
    const box = target.getBoundingClientRect();
    const covered = box.bottom - actions.getBoundingClientRect().top;
    if (covered > 0) pane.scrollTop += covered + 12;
    else if (box.top < pane.getBoundingClientRect().top) target.scrollIntoView({block:'nearest'});
  });
}

function attachSendBar(form, artifact, values, draft, { onSubmit, onCancel }) {
  const {area: feedback, validate} = addFeedback(form, draft.feedback ?? (artifact.editing ? artifact.feedback ?? '' : ''));
  const controls = addSendControls(form, artifact.editing && onCancel);
  keepInputVisible(form, controls.actions);
  const { submit, review, override } = controls;
  let mode = 'editing';
  const changeMode = event => {
    mode = transitionSubmission(mode, event);
    updateControls(form, controls, feedback, mode);
  };
  const changed = () => {
    if (mode === 'review') changeMode('input');
    saveDraft(artifact, values, feedback.value);
  };
  form.addEventListener('input', changed);
  // Moving focus to Review commits a textarea change event. Only fresh input
  // should cancel review. Radio and checkbox values update on change.
  form.addEventListener('change', event => {
    if (event.target.type === 'radio' || event.target.type === 'checkbox') changed();
  });
  review.addEventListener('click', () => {
    changeMode('cancel');
    const [first] = missingAnswers(artifact.fields, values);
    const group = form.querySelectorAll('fieldset')[artifact.fields.indexOf(first)];
    group?.querySelector('input, textarea')?.focus();
    group?.scrollIntoView({block: 'center'});
  });
  async function send(allowPartial) {
    if (mode === 'sending' || (allowPartial && mode !== 'review')) return;
    if (!validate()) {
      feedback.focus();
      return;
    }
    const check = validateFormSubmission(artifact, values, { feedback: feedback.value, allowPartial });
    if (!check.ok) {
      changeMode('incomplete');
      showOmissions(form, controls, feedback, check.errors.length, artifact.fields);
      return;
    }
    changeMode(allowPartial ? 'override' : 'complete');
    try {
      await onSubmit?.(check.payload);
    } finally {
      changeMode('finish');
    }
  }
  override.addEventListener('click', () => void send(true));
  form.addEventListener('submit', event => {
    event.preventDefault();
    void send(false);
  });
  form.addEventListener('keydown', event => {
    if (event.key === 'Escape' && !event.isComposing && mode !== 'sending' && (mode === 'review' || artifact.editing)) {
      event.preventDefault();
      if (mode === 'review') { changeMode('cancel'); submit.focus(); }
      else onCancel?.();
      return;
    }
    if (event.key !== 'Enter' || !(event.metaKey || event.ctrlKey) || event.isComposing) return;
    event.preventDefault();
    if (mode === 'editing' && !event.repeat) submit.click();
  });
}

export function renderFormArtifact(artifact, options = {}) {
  const {delivery, hideWaitingHumanPill, onReload} = options;
  if (artifact.submittedAt && (options.previousRequest || (!artifact.conflict && !artifact.editing))) return renderAnswer(artifact, options);
  const root = makeEl("section", "artifact artifact-form");
  const draft = draftFor(artifact);
  const values = initialValues(artifact.fields || [], draft, artifact.editing ? artifact.answers : null);
  if (draft.changed || artifact.reloaded) {
    root.append(makeEl("p", "banner banner-warn", "This request changed. Review the current choices before you send."));
  }


  const deliveryInfo = formatDeliveryStatus(delivery);
  if (deliveryInfo && !artifact.editing && !(hideWaitingHumanPill && deliveryInfo.stage === "waiting_human")) {
    const statusRow = makeEl("div", "form-delivery-bar");
    statusRow.dataset.deliveryStage = deliveryInfo.stage;
    statusRow.append(
      makeEl("span", `delivery-pill delivery-pill-${deliveryInfo.tone}`, deliveryInfo.label),
    );
    root.append(statusRow);
  }
  if (artifact.description) {
    const brief = makeEl("div", "form-description form-brief");
    brief.append(renderMarkdownFragment(artifact.description));
    if (artifact.description.length > 360 && !artifact.fields.some(field => (field.type ?? field.kind) === "confirm")) {
      const context = makeEl("details", "form-background");
      context.append(makeEl("summary", null, "Read background"), brief);
      root.append(context);
    } else {
      root.append(brief);
    }
  }


  const formMedia = renderFormMediaList(artifact.media);
  if (formMedia) {
    root.append(formMedia);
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
  if (artifact.conflict) return root;

  const form = makeEl("form", "postbox-form");

  for (const field of artifact.fields || []) {
    const fieldKind = field.kind ?? field.type;
    const group = makeEl("fieldset", "form-group");
    const legend = makeEl("legend", "form-label");
    appendInline(legend, field.label || "", { allowImages: false });
    if (!field.required && !/optional\)?$/i.test(field.label)) legend.append(makeEl("span", "optional-label", "Optional"));
    group.append(legend);

    if (field.description) {
      const fieldDesc = makeEl("div", "form-field-description");
      fieldDesc.append(renderMarkdownFragment(field.description));
      group.append(fieldDesc);
    }

    const fieldMedia = renderFormMediaList(field.media);
    if (fieldMedia) {
      group.append(fieldMedia);
    }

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
        const optSpan = makeEl("span", "choice-label");
        appendInline(optSpan, opt, { allowImages: false });
        label.append(input, optSpan);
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
        const optSpan = makeEl("span", "choice-label");
        appendInline(optSpan, opt, { allowImages: false });
        label.append(input, optSpan);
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
      range.step = String(field.step ?? 1);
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
      area.rows = 2;
      if (field.max_length) area.maxLength = field.max_length;
      area.value = String(values[field.id] || "");
      area.placeholder = field.placeholder || "";
      area.setAttribute("aria-label", field.label);
      area.addEventListener("input", () => {
        values[field.id] = area.value;
      });
      group.append(area);
    } else if (fieldKind === "confirm") {
      const options = makeEl("div", "choice-list confirm-options");
      for (const answer of [true, false]) {
        const selected = values[field.id] === answer;
        const label = makeEl("label", "choice-item " + (answer ? "confirm-item" : "decline-item"));
        label.classList.toggle("is-checked", selected);
        const input = document.createElement("input");
        input.name = "field-" + field.id;
        input.type = "radio";
        input.checked = selected;
        input.value = String(answer);
        input.addEventListener("change", () => {
          values[field.id] = answer;
          for (const option of options.children) option.classList.toggle("is-checked", option === label);
        });
        // Consent text must match the receipt. Do not interpret it as Markdown or strip suffixes.
        const text = answer ? (field.statement || formatConfirmStatement("")) : "Decline";
        const span = makeEl("span", "choice-label", text);
        label.append(input, span);
        options.append(label);
      }
      group.append(options);
    }

    form.append(group);
  }

  attachSendBar(form, artifact, values, draft, options);
  root.append(form);
  return root;
}

// 3. Unified / Side-by-Side Diff viewer with per-hunk Accept / Reject, revision history, and find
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

  const hunksContainer = makeEl("div", "diff-hunks");
  const findCtrl = createFindBar(hunksContainer);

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
    findCtrl.rerun();
  }

  unifiedBtn.addEventListener("click", () => {
    mode = "unified";
    drawHunks();
  });
  splitBtn.addEventListener("click", () => {
    mode = "split";
    drawHunks();
  });

  const hasRevBar = attachRevisionBar(root, artifact, {
    onRenderContent: (_chosenRev, diffPanel) => {
      if (diffPanel) {
        hunksContainer.replaceChildren(diffPanel);
      } else {
        drawHunks();
      }
    },
    onAfterChange: () => findCtrl.rerun(),
  });

  root.append(toolbar, findCtrl.bar, hunksContainer);
  if (!hasRevBar) {
    drawHunks();
  }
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
    summary.textContent = `${pickedCount} picked, ${active.length} shown`;

    const sliceState = paginateGallery(active, page, perPage);
    page = sliceState.page;
    grid.replaceChildren();

    for (const item of sliceState.slice) {
      const card = makeEl("article", `gallery-card ${item.picked ? "is-picked" : ""}`);
      const frame = makeEl("div", "gallery-frame");
      // The built-in icon study draws swatches. Never substitute a swatch for a supplied source.
      frame.append(item.src === undefined && item.swatch
        ? buildGalleryTileSvg(item)
        : buildImage(item.src, item.title));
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

  if (Array.isArray(artifact.tables) && artifact.tables.length > 0) {
    for (const tb of artifact.tables) {
      const section = makeEl("div", "dashboard-table-block");
      if (tb.title) section.append(makeEl("h4", "dashboard-sub-heading", tb.title));
      const tableWrap = makeEl("div", "table-scroll");
      const table = makeEl("table", "data-table");
      const thead = document.createElement("thead");
      const htr = document.createElement("tr");
      for (const h of tb.columns || tb.headers || []) htr.append(makeEl("th", null, String(h ?? "")));
      thead.append(htr);
      const tbody = document.createElement("tbody");
      for (const row of tb.rows || []) {
        const tr = document.createElement("tr");
        for (const cell of row) tr.append(makeEl("td", null, String(cell ?? "")));
        tbody.append(tr);
      }
      table.append(thead, tbody);
      tableWrap.append(table);
      section.append(tableWrap);
      root.append(section);
    }
  } else if (artifact.table) {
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

  if (Array.isArray(artifact.series) && artifact.series.length > 0) {
    const seriesWrap = makeEl("div", "dashboard-series-grid");
    for (const ser of artifact.series) {
      const card = makeEl("article", "dashboard-series-card");
      const head = makeEl("div", "dashboard-series-head");
      head.append(
        makeEl("h4", "dashboard-sub-heading", ser.title || ser.id || "Series"),
        makeEl("span", "mono-meta", String(ser.kind || "series")),
      );
      card.append(head);
      const pts = Array.isArray(ser.points) ? ser.points : [];
      const maxY = pts.reduce((acc, p) => Math.max(acc, Math.abs(Number(p.y) || 0)), 0) || 1;
      const bars = makeEl("div", "dashboard-series-bars");
      for (const pt of pts) {
        const row = makeEl("div", "dashboard-series-row");
        const label = makeEl("span", "mono-meta dashboard-series-x", String(pt.x ?? ""));
        const track = makeEl("div", "dashboard-series-track");
        const fill = makeEl("div", "dashboard-series-fill");
        const pct = Math.max(2, Math.min(100, Math.round((Math.abs(Number(pt.y) || 0) / maxY) * 100)));
        fill.style.width = `${pct}%`;
        track.append(fill);
        const val = makeEl("span", "mono-meta dashboard-series-y", String(pt.y ?? ""));
        row.append(label, track, val);
        bars.append(row);
      }
      card.append(bars);
      seriesWrap.append(card);
    }
    root.append(seriesWrap);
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
      detail.textContent = `${item.at}: ${item.label} (${item.detail})`;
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

const HTML_IFRAME_CSP = "default-src 'none'; script-src 'none'; base-uri 'none'; form-action 'none'; frame-src 'none'; style-src 'unsafe-inline'; img-src data:; font-src data:;";
const HTML_VIEW = Object.freeze({ READER: 'reader', FULL: 'full' });
const MAX_READER_HEIGHT = 12000;

export function buildSandboxedHtmlSrcdoc(rendered, theme = globalThis.document?.documentElement?.dataset?.theme) {
  const source = String(rendered ?? '');
  const policy = `<meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="${HTML_IFRAME_CSP}">`;
  // Only the server's canonical prefix can precede the CSP. Never search arbitrary
  // HTML for a <head> token: it could be inside a comment, attribute or stylesheet.
  const prefix = source.match(/^[\t\n\f\r ]*<!doctype html>[\t\n\f\r ]*<html(?: (?:id|class|style|lang|dir|role|title|hidden|tabindex|width|height|(?:aria|data)-[\w.:-]*)="[^"<>]*")*>[\t\n\f\r ]*<head>/i)?.[0];
  if (prefix) return prefix + policy + source.slice(prefix.length);

  // Legacy or malformed wrappers are not fragments. Fail closed instead of trying
  // to sanitize HTML again with string replacements in the browser.
  const fragment = /<(?:!|\/?(?:html|head|body|meta|base|link)\b)/i.test(source) ? '' : source;
  const scheme = theme === 'dark' || theme === 'light' ? theme : 'light dark';
  const base = `<style>:root{color-scheme:${scheme};font-family:system-ui,sans-serif;overflow-wrap:anywhere}img,svg{max-width:100%}</style>`;
  return `<!DOCTYPE html><html lang="en"><head>${policy}${base}</head><body>${fragment}</body></html>`;
}

// 6. The same iframe stays mounted in the reader and in the modal top layer.
export function renderHtmlArtifact(artifact, { theme, onTitle } = {}) {
  const root = makeEl('dialog', 'artifact artifact-html');
  root.setAttribute('open', '');
  const toolbar = makeEl('div', 'html-artifact-toolbar');
  const title = makeEl('strong', 'html-artifact-title', artifact.title || 'HTML artifact');
  const toggle = makeEl('button', 'btn btn-quiet', 'Open full view');
  toggle.type = 'button';
  toolbar.append(title, toggle);
  const frame = makeEl('iframe', 'html-artifact-frame');
  // Same origin lets the parent measure layout. Never grant scripts: the sandbox
  // also denies forms, popups and top navigation. CSP independently denies scripts.
  frame.setAttribute('sandbox', 'allow-same-origin');
  frame.setAttribute('referrerpolicy', 'no-referrer');
  frame.setAttribute('title', title.textContent);
  root.setAttribute('aria-label', title.textContent);
  let view = { tag: HTML_VIEW.READER };
  let observer;
  let pending = 0;
  function measure() {
    if (pending || view.tag !== HTML_VIEW.READER) return;
    pending = requestAnimationFrame(() => {
      pending = 0;
      if (!frame.isConnected || view.tag !== HTML_VIEW.READER || !frame.contentDocument?.body) return;
      // Measure from a stable viewport each time, so 100vh layouts cannot grow on
      // every observation and a collapsed disclosure can shrink the frame again.
      // Keep the parent's scroll range intact during the temporary shrink.
      root.style.minHeight = `${root.offsetHeight}px`;
      frame.style.removeProperty('height');
      const { documentElement: page, body } = frame.contentDocument;
      // scrollHeight includes the viewport even if a short document does not fill it.
      const height = page.scrollHeight > page.clientHeight || !page.offsetHeight
        ? page.scrollHeight : Math.max(page.offsetHeight, body.offsetTop + body.scrollHeight);
      frame.style.height = `${Math.min(height, MAX_READER_HEIGHT)}px`;
      root.style.removeProperty('min-height');
    });
  }
  // WebKit also blocks parent-installed key handlers in the scriptless document.
  // Return focus after a background tap, but never steal it from a native control.
  function restoreFocus() {
    requestAnimationFrame(() => {
      const doc = frame.contentDocument;
      if (view.tag === HTML_VIEW.FULL && document.activeElement === frame && doc?.activeElement === doc?.body) {
        toggle.focus({ preventScroll: true });
      }
    });
  }
  const back = () => transition('back');
  /** @param {'open' | 'close' | 'back' | 'detach'} event */
  function transition(event) {
    if (view.tag === HTML_VIEW.READER && event === 'open') {
      root.close();
      root.showModal();
      toggle.textContent = 'Close full view';
      window.addEventListener('blur', restoreFocus);
      let entry = null;
      try {
        const key = window.navigation?.currentEntry?.key;
        // No app entry key (app.js ENTRY_KEY): once the modal closes, a history move
        // into this entry is a move like any other and starts a visit for its address.
        history.pushState({ ...history.state, htmlFullView: true, postboxEntry: null }, '');
        entry = { key };
        window.addEventListener('popstate', back, { once: true });
      } catch (error) {
        console.warn('Browser history is unavailable for full view.', error.name);
      }
      view = { tag: HTML_VIEW.FULL, entry };
    } else if (view.tag === HTML_VIEW.FULL && event !== 'open') {
      window.removeEventListener('popstate', back);
      window.removeEventListener('blur', restoreFocus);
      // Local links can add iframe history. Use the exact parent entry, never
      // history.length (which includes forward entries and can overshoot the app).
      if (event !== 'back' && view.entry && history.state?.htmlFullView) {
        if (view.entry.key) {
          window.navigation.traverseTo(view.entry.key).finished.catch(error => {
            console.warn('Could not return to the reader history entry.', error.name);
          });
        } else history.back();
      }
      view = { tag: HTML_VIEW.READER };
      if (event === 'detach') return;
      root.close();
      root.show();
      toggle.textContent = 'Open full view';
      measure();
    } else return;
    toggle.focus({ preventScroll: true });
  }
  function keydown(event) {
    if (view.tag !== HTML_VIEW.FULL) return;
    event.stopPropagation(); // No Mail shortcuts behind the modal.
    if (event.key === 'Escape' || event.key === 'BrowserBack') {
      event.preventDefault();
      transition('close');
    }
  }
  toggle.addEventListener('click', () => transition(view.tag === HTML_VIEW.FULL ? 'close' : 'open'));
  root.addEventListener('cancel', event => { event.preventDefault(); transition('close'); });
  root.addEventListener('keydown', keydown);
  frame.addEventListener('load', () => {
    observer?.disconnect();
    const doc = frame.contentDocument;
    if (!doc?.body) return;
    if (doc.title) {
      title.textContent = doc.title;
      frame.setAttribute('title', doc.title);
      root.setAttribute('aria-label', doc.title);
      onTitle?.(doc.title);
    }
    // Bare fragments on links resolve against the embedding URL in WebKit. Pin
    // them to this document before enabling interaction. No frame scripts needed.
    for (const link of doc.querySelectorAll('a')) {
      const href = link.getAttribute('href') || link.getAttribute('xlink:href');
      link.removeAttribute('xlink:href');
      link.removeAttribute('target');
      if (href?.startsWith('#')) link.setAttribute('href', `about:srcdoc${href}`);
      else link.removeAttribute('href');
    }
    frame.inert = false;
    observer = new ResizeObserver(() => {
      if (!frame.isConnected) {
        observer.disconnect();
        transition('detach');
      } else measure();
    });
    observer.observe(document.documentElement); // Host height can change without a width change.
    observer.observe(frame);
    observer.observe(doc.body);
    observer.observe(doc.documentElement);
    doc.fonts.ready.then(measure);
    measure();
  });
  frame.inert = true;
  frame.setAttribute('srcdoc', buildSandboxedHtmlSrcdoc(artifact.html, theme));
  root.append(toolbar, frame);
  return root;
}

// 7. Link-preview Card artifact
export function renderCardArtifact(artifact) {
  const root = makeEl("section", "artifact artifact-card");
  const body = makeEl("article", "card-artifact-surface");
  const metaParts = ["Card"];
  if (artifact?.rev || artifact?.artifact_rev) {
    metaParts.push(`rev ${artifact.artifact_rev ?? artifact.rev}`);
  }
  if (artifact?.private != null) {
    metaParts.push(artifact.private ? "Private" : "Public");
  }
  body.append(makeEl("p", "mono-meta card-artifact-kicker", metaParts.join(" · ")));
  if (artifact?.description) {
    body.append(makeEl("p", "card-artifact-desc", String(artifact.description)));
  }
  const tags = Array.isArray(artifact?.tags) ? artifact.tags.filter(Boolean) : [];
  if (tags.length > 0) {
    const tagList = makeEl("div", "card-artifact-tags");
    for (const tag of tags) {
      tagList.append(makeEl("span", "card-artifact-tag", `#${String(tag).replace(/^#/, "")}`));
    }
    body.append(tagList);
  }
  if (artifact?.author) {
    body.append(makeEl("p", "mono-meta card-artifact-author", `Author: ${artifact.author}`));
  }
  root.append(body);
  return root;
}

// 8. Motion timeline artifact (fps, dimensions, tracks, and keyframes)
export function renderMotionArtifact(artifact) {
  const root = makeEl("section", "artifact artifact-motion");
  const fps = Number(artifact?.fps) || 60;
  const durationMs = Number(artifact?.duration_ms) || 0;
  const width = Number(artifact?.width) || 0;
  const height = Number(artifact?.height) || 0;
  const tracks = Array.isArray(artifact?.tracks) ? artifact.tracks : [];

  const meta = makeEl("div", "motion-meta-strip");
  const chips = [
    `${fps} fps`,
    `${durationMs} ms`,
    width > 0 && height > 0 ? `${width}×${height}` : null,
    `${tracks.length} ${tracks.length === 1 ? "track" : "tracks"}`,
  ].filter(Boolean);
  for (const label of chips) {
    meta.append(makeEl("span", "phase-tag", label));
  }
  root.append(meta);

  if (tracks.length === 0) {
    root.append(makeEl("p", "meta-text", "No tracks in this motion timeline."));
    return root;
  }

  const list = makeEl("div", "motion-track-list");
  for (const track of tracks) {
    const card = makeEl("article", "motion-track-card");
    const head = makeEl("div", "motion-track-head");
    head.append(
      makeEl("strong", "motion-track-target", String(track.target || track.id || "track")),
      makeEl("span", "mono-meta", String(track.property || "")),
    );
    card.append(head);

    const kfs = Array.isArray(track.keyframes) ? track.keyframes : [];
    const kfList = makeEl("ul", "motion-keyframe-list");
    for (const kf of kfs) {
      const li = makeEl("li", "motion-keyframe-row");
      const valText =
        typeof kf.value === "string" || typeof kf.value === "number" || typeof kf.value === "boolean"
          ? String(kf.value)
          : JSON.stringify(kf.value);
      li.append(
        makeEl("span", "mono-meta", `${kf.time_ms ?? 0} ms`),
        makeEl("span", "motion-keyframe-val", valText),
        makeEl("span", "mono-meta", String(kf.easing || "linear")),
      );
      kfList.append(li);
    }
    card.append(kfList);
    list.append(card);
  }
  root.append(list);
  return root;
}
