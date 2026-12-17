/**
 * Pure text layout for Postbox rows in Pi's terminal UI. No dependency on
 * pi-tui: lines are built from plain-text segments, cut to the width, and
 * painted last with the session theme. Peer text is untrusted, so it loses
 * every terminal control sequence before layout. Pi stops with an error when
 * a line is wider than the terminal, so every width here is an upper bound of
 * what Pi measures: a doubtful character counts as two columns.
 */
import os from "node:os";

/** @typedef {{ text: string, color?: string, bold?: boolean, link?: string }} Seg */

const ESCAPE_SEQUENCE = /\x1b(?:\[[0-?]*[ -/]*[@-~]|\][^\x07\x1b]*(?:\x07|\x1b\\)?|[PX^_][^\x1b]*(?:\x1b\\)?|[@-Z\\-_])/g;
// C0 controls except tab and newline, DEL, C1 controls, bidi and invisible format characters.
const CONTROL = /[\x00-\x08\x0b-\x1f\x7f-\x9f\u200b-\u200f\u2028-\u202e\u2060-\u206f\ufeff\ufe00-\ufe0f]/g;
const COMBINING = /[\u0300-\u036f\u1ab0-\u1aff\u1dc0-\u1dff\u20d0-\u20ff\ufe20-\ufe2f]/;

/**
 * Untrusted text as plain, printable lines: no escape sequences, no controls,
 * tabs as two spaces, no carriage returns, no mark without a base character.
 * @param {unknown} value
 * @returns {string}
 */
export function sanitizeText(value) {
  if (typeof value !== "string") return "";
  return value
    .replace(/\r\n?/g, "\n")
    .replace(ESCAPE_SEQUENCE, "")
    .replace(/\t/g, "  ")
    .replace(CONTROL, "")
    .replace(/(^|[\s])[\u0300-\u036f\u1ab0-\u1aff\u1dc0-\u1dff\u20d0-\u20ff\ufe20-\ufe2f]+/gu, "$1");
}

/** Untrusted text as one line with single spaces. */
export function flatText(value) {
  return sanitizeText(value).replace(/\s+/g, " ").trim();
}

function isWide(cp) {
  if (cp < 0x1100) return false;
  if (cp <= 0x115f) return true; // Hangul Jamo
  if (cp < 0x2300) return false; // Scripts, punctuation, arrows, math: narrow
  if (cp <= 0x23ff) return true; // Misc technical has emoji (watch, hourglass)
  if (cp < 0x25a0) return false; // Control pictures, enclosed, box drawing, blocks
  if (cp <= 0x25ff) return cp === 0x25fd || cp === 0x25fe;
  if (cp <= 0x27bf) return true; // Misc symbols and dingbats: emoji presentation is common
  if (cp < 0x2b00) return false; // Arrows, braille
  if (cp <= 0x2bff) return true;
  if (cp < 0x2e80) return false;
  if (cp >= 0xe000 && cp <= 0xf8ff) return false; // Private use (icon fonts)
  if (cp >= 0xff61 && cp <= 0xffdc) return false; // Halfwidth forms
  if (cp >= 0xffe8 && cp <= 0xffee) return false;
  return true; // CJK, Hangul, fullwidth forms, emoji and every later plane
}

/** Columns of one code point: an upper bound of Pi's measure. */
export function charWidth(ch) {
  const cp = ch.codePointAt(0) ?? 0;
  if (cp < 0x20) return 0;
  if (cp < 0x7f) return 1;
  if (COMBINING.test(ch)) return 0;
  return isWide(cp) ? 2 : 1;
}

/** Columns of plain text (no escape sequences). */
export function textWidth(text) {
  let width = 0;
  for (const ch of text) width += charWidth(ch);
  return width;
}

/** Columns of a painted string: escape sequences take no room. */
export function visibleWidth(str) {
  return textWidth(String(str).replace(ESCAPE_SEQUENCE, ""));
}

/** Plain text cut to `width` columns, with an ellipsis when cut. */
export function truncateText(text, width, ellipsis = "…") {
  if (width <= 0) return "";
  if (textWidth(text) <= width) return text;
  const room = width - textWidth(ellipsis);
  let out = "";
  let used = 0;
  for (const ch of text) {
    const w = charWidth(ch);
    if (used + w > room) break;
    out += ch;
    used += w;
  }
  return room >= 0 ? out + ellipsis : "";
}

export function isWebUrl(url) {
  return typeof url === "string" && /^https?:\/\/[^\s\x00-\x1f\x7f]+$/i.test(url) && url.length <= 2048;
}

function noColorEnv() {
  return typeof process !== "undefined" && typeof process.env?.NO_COLOR === "string" && process.env.NO_COLOR !== "";
}

/**
 * Theme painter. A theme without a color must not cost the row a frame.
 * With NO_COLOR set, lines stay plain: the glyphs and words carry the meaning.
 * @param {{ fg?: Function, bold?: Function } | undefined} theme
 * @param {{ noColor?: boolean }} [opts]
 */
export function createPaint(theme, opts = {}) {
  const noColor = opts.noColor ?? noColorEnv();
  return {
    noColor,
    fg(key, text) {
      if (noColor || !text || typeof theme?.fg !== "function") return text;
      try {
        return theme.fg(key, text);
      } catch {
        return text;
      }
    },
    bold(text) {
      if (noColor || !text || typeof theme?.bold !== "function") return text;
      try {
        return theme.bold(text);
      } catch {
        return text;
      }
    },
    link(text, url) {
      if (noColor || !text || !isWebUrl(url)) return text;
      return `\x1b]8;;${url}\x1b\\${text}\x1b]8;;\x1b\\`;
    },
  };
}

function paintSeg(paint, seg, text) {
  if (!text) return "";
  let out = seg.bold ? paint.bold(text) : text;
  if (seg.color) out = paint.fg(seg.color, out);
  return seg.link ? paint.link(out, seg.link) : out;
}

export function segsWidth(segs) {
  return segs.reduce((sum, seg) => sum + textWidth(seg.text), 0);
}

/**
 * One painted line from segments, cut to `width` columns.
 * @param {Seg[]} segs
 * @param {number} width
 * @param {ReturnType<typeof createPaint>} paint
 */
export function renderSegs(input, width, paint) {
  // Neighbours with one style paint as one run.
  const segs = [];
  for (const seg of input) {
    const prev = segs[segs.length - 1];
    if (prev && prev.color === seg.color && prev.bold === seg.bold && prev.link === seg.link) prev.text += seg.text;
    else if (seg.text) segs.push({ ...seg });
  }
  const total = segsWidth(segs);
  const cut = total > width;
  const room = cut ? Math.max(0, width - 1) : width;
  let used = 0;
  let out = "";
  let last = null;
  for (const seg of segs) {
    if (used >= room) break;
    let text = "";
    for (const ch of seg.text) {
      const w = charWidth(ch);
      if (used + w > room) break;
      text += ch;
      used += w;
    }
    if (text) last = seg;
    out += paintSeg(paint, seg, text);
    if (text.length < seg.text.length) break;
  }
  if (cut && width > 0) out += paintSeg(paint, { color: last?.color ?? "dim" }, "…");
  return out;
}

/**
 * Left segments with a right-aligned rail. The rail goes first when the room runs out.
 */
export function renderSplit(left, right, width, paint) {
  const rw = segsWidth(right);
  const lw = segsWidth(left);
  if (rw === 0 || lw + 2 + rw > width) {
    if (rw > 0 && lw + 2 + rw > width && width - rw - 2 >= Math.min(lw, 24)) {
      return renderSegs([...left], width - rw - 2, paint) + " ".repeat(2) + renderSegs(right, rw, paint);
    }
    return renderSegs(left, width, paint);
  }
  return renderSegs(left, lw, paint) + " ".repeat(width - lw - rw) + renderSegs(right, rw, paint);
}

/**
 * Word-wrap segments to `width`, with a prefix on the first line and another on the rest.
 * @param {Seg[]} segs
 * @param {number} width
 * @param {{ first?: Seg[], rest?: Seg[] }} [prefix]
 * @returns {Seg[][]}
 */
export function wrapSegs(segs, width, prefix = {}) {
  const first = prefix.first ?? [];
  const rest = prefix.rest ?? first;
  const lines = [];
  let line = [...first];
  let used = segsWidth(first);
  let start = used;
  let pending = null;
  const push = () => {
    lines.push(line);
    line = [...rest];
    used = segsWidth(rest);
    start = used;
    pending = null;
  };
  for (const seg of segs) {
    for (const token of seg.text.split(/( +)/)) {
      if (!token) continue;
      if (token.startsWith(" ")) {
        if (used > start) pending = { ...seg, text: " " };
        continue;
      }
      let word = token;
      const gap = pending ? 1 : 0;
      if (used + gap + textWidth(word) <= width) {
        if (pending) line.push(pending);
        line.push({ ...seg, text: word });
        used += gap + textWidth(word);
        pending = null;
        continue;
      }
      if (used > start) push();
      // A word longer than the line breaks at the width.
      while (textWidth(word) > width - used && width - used > 0) {
        let part = "";
        let w = 0;
        for (const ch of word) {
          const cw = charWidth(ch);
          if (used + w + cw > width) break;
          part += ch;
          w += cw;
        }
        if (!part) break;
        line.push({ ...seg, text: part });
        word = word.slice(part.length);
        push();
      }
      if (word) {
        line.push({ ...seg, text: word });
        used += textWidth(word);
      }
    }
  }
  if (used > start || lines.length === 0) lines.push(line);
  return lines;
}

const INLINE = /(`[^`\n]+`)|(\*\*[^*\n]+\*\*)|(\[[^\]\n]+\]\([^)\s]+\))|(https?:\/\/[^\s<>()]+)/g;

/**
 * Inline Markdown: code spans, strong text, links and bare URLs. Everything else stays literal.
 * @param {string} text
 * @param {string} color
 * @returns {Seg[]}
 */
export function inlineSegs(text, color) {
  const segs = [];
  let at = 0;
  for (const m of text.matchAll(INLINE)) {
    if (m.index > at) segs.push({ text: text.slice(at, m.index), color });
    const [whole, code, strong, link, url] = m;
    if (code) segs.push({ text: code.slice(1, -1), color: "mdCode" });
    else if (strong) segs.push({ text: strong.slice(2, -2), color, bold: true });
    else if (link) {
      const close = link.indexOf("](");
      const label = link.slice(1, close);
      const href = link.slice(close + 2, -1);
      segs.push({ text: label, color: "mdLink", ...(isWebUrl(href) ? { link: href } : {}) });
      if (href !== label) segs.push({ text: ` (${href})`, color: "mdLinkUrl" });
    } else if (url) segs.push({ text: url, color: "mdLink", ...(isWebUrl(url) ? { link: url } : {}) });
    at = m.index + whole.length;
  }
  if (at < text.length) segs.push({ text: text.slice(at), color });
  return segs;
}

/**
 * Line-based Markdown for chat bodies: headings, lists, quotes, rules, code
 * fences and inline marks. Line breaks stay as written. No recursion, so a
 * hostile body costs linear time.
 * @param {string} body sanitized text
 * @param {number} width
 * @param {{ color?: string, maxLines?: number }} [opts]
 * @returns {Seg[][]}
 */
export function markdownLines(body, width, opts = {}) {
  const color = opts.color ?? "customMessageText";
  const out = [];
  let fence = null;
  let blank = false;
  const lines = body.replace(/\n+$/, "").split("\n");
  for (const raw of lines) {
    if (opts.maxLines !== undefined && out.length > opts.maxLines) break;
    const fenceMatch = /^\s{0,3}(`{3,}|~{3,})/.exec(raw);
    if (fenceMatch) {
      fence = fence === null ? fenceMatch[1][0] : fence === fenceMatch[1][0] ? null : fence;
      continue;
    }
    if (fence !== null) {
      out.push(...wrapSegs([{ text: raw.replace(/\s+$/, ""), color: "mdCodeBlock" }], width, { first: [{ text: "  " }] }));
      blank = false;
      continue;
    }
    const line = raw.replace(/\s+$/, "");
    if (line.trim() === "") {
      if (!blank && out.length > 0) out.push([]);
      blank = true;
      continue;
    }
    blank = false;
    let m;
    if ((m = /^\s{0,3}(#{1,6})\s+(.*)$/.exec(line))) {
      const segs = inlineSegs(m[2].replace(/\s+#+$/, ""), "mdHeading").map((s) => ({ ...s, bold: true }));
      out.push(...wrapSegs(segs, width));
    } else if (/^\s{0,3}([-*_])(\s*\1){2,}$/.test(line)) {
      out.push([{ text: "─".repeat(Math.max(1, Math.min(width, 24))), color: "mdHr" }]);
    } else if ((m = /^\s*((?:>\s?)+)(.*)$/.exec(line))) {
      const depth = Math.min(4, (m[1].match(/>/g) ?? []).length);
      const bar = [{ text: "│ ".repeat(depth), color: "mdQuoteBorder" }];
      out.push(...wrapSegs(inlineSegs(m[2], "mdQuote"), width, { first: bar, rest: bar }));
    } else if ((m = /^(\s*)([-*+]|\d{1,9}[.)])\s+(.*)$/.exec(line))) {
      const indent = " ".repeat(Math.min(8, m[1].length));
      const marker = /^\d/.test(m[2]) ? m[2] : "•";
      const first = [{ text: indent }, { text: marker, color: "mdListBullet" }, { text: " " }];
      const rest = [{ text: " ".repeat(segsWidth(first)) }];
      out.push(...wrapSegs(inlineSegs(m[3], color), width, { first, rest }));
    } else {
      out.push(...wrapSegs(inlineSegs(line, color), width));
    }
  }
  while (out.length > 0 && out[out.length - 1].length === 0) out.pop();
  return out;
}

/** Columns: pad plain text on the right to `width`, cut when longer. */
export function padText(text, width) {
  const cut = truncateText(text, width);
  return cut + " ".repeat(Math.max(0, width - textWidth(cut)));
}

/** Short form of a long id for a collapsed row: the start and the end stay. */
/** A path for the screen: the home folder as "~". */
export function displayPath(filePath, home = os.homedir()) {
  const text = flatText(filePath);
  if (!home || home === "/") return text;
  if (text === home) return "~";
  return text.startsWith(home + "/") ? `~${text.slice(home.length)}` : text;
}

/** The name an agent shows. An agent cannot show as the owner: those names read as "unknown". */
export function agentName(name) {
  const text = flatText(name);
  return !text || /^(owner|human)$/i.test(text) ? "unknown" : text;
}

export function shortId(id) {
  const text = flatText(id);
  return text.length > 14 ? `${text.slice(0, 8)}…${text.slice(-4)}` : text;
}

/** Bytes as a short size: 812 B, 1.2 KB, 3.4 MB. */
export function formatBytes(bytes) {
  if (!Number.isFinite(bytes) || bytes < 0) return "";
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

/**
 * Wall clock time of a Unix time in milliseconds, 24 h, in the local zone or `timeZone`.
 */
export function formatClock(ms, timeZone) {
  if (!Number.isFinite(ms) || ms <= 0) return "";
  try {
    return new Intl.DateTimeFormat("en-GB", { hour: "2-digit", minute: "2-digit", hourCycle: "h23", ...(timeZone ? { timeZone } : {}) })
      .format(new Date(ms));
  } catch {
    return "";
  }
}

/** A component for Pi that draws `draw(width)` and keeps the last lines for the same width and key. */
export function lineComponent(draw, key = () => "") {
  let cache = null;
  return {
    render(width) {
      const w = Math.max(1, Math.floor(width));
      const k = key();
      if (cache && cache.width === w && cache.key === k) return cache.lines;
      const lines = draw(w);
      cache = { width: w, key: k, lines };
      return lines;
    },
    invalidate() {
      cache = null;
    },
  };
}
